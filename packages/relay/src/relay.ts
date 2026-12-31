import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, WebSocket } from 'ws'
import { decodeFrame, encodeFrame, type Target } from './frames.ts'

// Forwards messages between the members of a room. It knows who is connected and
// who opened the room, and nothing about documents, roles or cursors: the payload
// of a data frame is passed on unread. Its rules only protect the transport.
type Member = { id: string; token: string; socket?: WebSocket }
type Room = { id: string; owner: Member; members: Map<string, Member>; touched: number }
export type RelayOptions = { idleMs?: number; maxMembers?: number; maxRooms?: number; maxPayload?: number }
export type Relay = ReturnType<typeof createRelay>

const alive = new WeakSet<WebSocket>()
const maxBuffered = 4_000_000

export function createRelay({ idleMs = 30 * 60_000, maxMembers = 10_001, maxRooms = 100, maxPayload = 4_000_000 }: RelayOptions = {}) {
  const rooms = new Map<string, Room>()
  const server = new WebSocketServer({ noServer: true, maxPayload })
  let closing = false

  const send = (member: Member, data: string | Uint8Array): void => {
    const { socket } = member
    if (socket?.readyState !== WebSocket.OPEN) return
    // A member that cannot keep up reconnects and starts from a new snapshot.
    if (socket.bufferedAmount > maxBuffered) socket.close(1013, 'Slow consumer; reconnect for snapshot')
    else socket.send(data, { binary: typeof data !== 'string' })
  }
  const notify = (member: Member, message: Record<string, unknown>): void => send(member, JSON.stringify(message))
  const others = (room: Room, member: Member): Member[] => [...room.members.values()].filter(other => other !== member)

  const enter = (message: any): { room: Room; member: Member } => {
    if (message.type === 'create') {
      if (rooms.size >= maxRooms) throw new Error('Server session limit reached')
      const member: Member = { id: randomUUID(), token: randomUUID() }
      const room: Room = { id: randomUUID(), owner: member, members: new Map([[member.id, member]]), touched: Date.now() }
      rooms.set(room.id, room)
      return { room, member }
    }
    const room = rooms.get(message.room)
    if (message.type === 'join') {
      if (!room) throw new Error('Session unavailable or expired')
      if (room.members.size >= maxMembers) throw new Error('Session participant limit reached')
      const member: Member = { id: randomUUID(), token: randomUUID() }
      room.members.set(member.id, member)
      return { room, member }
    }
    if (message.type !== 'resume') throw new Error('Authenticate first')
    const member = room?.members.get(message.id)
    if (!room || !member || member.token !== message.token) throw new Error('Invalid credentials')
    return { room, member }
  }

  const connect = (room: Room, member: Member, socket: WebSocket): void => {
    const previous = member.socket
    member.socket = socket
    room.touched = Date.now()
    previous?.close(1000, 'Connection replaced')
    const isOwner = member === room.owner
    notify(member, {
      type: 'welcome', room: room.id, id: member.id, token: member.token, owner: room.owner.id, ownerOnline: !!room.owner.socket,
      // Only the owner tracks who is there. Everybody else learns it from the owner.
      ...(isOwner ? { online: others(room, member).filter(other => other.socket).map(other => other.id) } : {}),
    })
    if (isOwner) for (const other of others(room, member)) notify(other, { type: 'owner', online: true })
    else notify(room.owner, { type: 'joined', id: member.id })
  }

  const disconnect = (room: Room, member: Member): void => {
    member.socket = undefined
    room.touched = Date.now()
    if (closing) return
    if (member === room.owner) for (const other of others(room, member)) notify(other, { type: 'owner', online: false })
    else notify(room.owner, { type: 'left', id: member.id })
  }

  const forward = (room: Room, member: Member, frame: Uint8Array): void => {
    const { header, payload } = decodeFrame(frame)
    const to = header.to as Target
    // Only the owner may address many members at once, so that one small message
    // of a guest cannot be multiplied by the relay.
    const many = to === 'all' || (Array.isArray(to) && to.length !== 1)
    if (many && member !== room.owner) throw new Error('Invalid target')
    const targets = to === 'owner' ? [room.owner] : to === 'all' ? others(room, member).filter(other => other.id !== header.except) : Array.isArray(to) ? to.map(id => room.members.get(id)).filter(target => !!target) : undefined
    if (!targets) throw new Error('Invalid target')
    const data = encodeFrame({ from: member.id }, payload)
    for (const target of targets) if (target !== member) send(target, data)
  }

  server.on('connection', (socket: WebSocket) => {
    let room: Room | undefined, member: Member | undefined
    alive.add(socket)
    const timeout = setTimeout(() => socket.close(1008, 'Authentication timeout'), 5000)
    socket.on('pong', () => alive.add(socket))
    socket.on('error', () => {})
    socket.on('message', (raw: Buffer, binary: boolean) => {
      try {
        if (!room || !member) {
          if (binary) throw new Error('Authenticate first')
          const entered = enter(JSON.parse(raw.toString()))
          clearTimeout(timeout)
          room = entered.room; member = entered.member
          connect(room, member, socket)
          return
        }
        if (member.socket !== socket) return
        room.touched = Date.now()
        if (binary) forward(room, member, raw)
        else if (JSON.parse(raw.toString()).type === 'ping') notify(member, { type: 'pong' })
        else throw new Error('Unknown message')
      } catch (error) {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'error', message: error instanceof Error ? error.message : String(error) }))
        socket.close(1008, member ? 'Rejected message' : 'Authentication failed')
      }
    })
    socket.on('close', () => {
      clearTimeout(timeout)
      if (room && member?.socket === socket) disconnect(room, member)
    })
  })

  // Abandoned TCP connections would otherwise look like online members.
  const heartbeat = setInterval(() => {
    for (const socket of server.clients) {
      if (alive.delete(socket)) socket.ping()
      else socket.terminate()
    }
  }, 30_000)
  const sweep = setInterval(() => {
    for (const [id, room] of rooms) {
      if (Date.now() - room.touched > idleMs && ![...room.members.values()].some(member => member.socket)) rooms.delete(id)
    }
  }, Math.min(idleMs, 60_000))
  heartbeat.unref(); sweep.unref()

  return {
    rooms,
    upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
      server.handleUpgrade(request, socket, head, webSocket => server.emit('connection', webSocket, request))
    },
    async close(): Promise<void> {
      closing = true
      clearInterval(heartbeat); clearInterval(sweep)
      for (const socket of server.clients) socket.terminate()
      await new Promise(resolve => server.close(resolve))
      rooms.clear()
    },
  }
}

/** Browsers send an origin. Pages of other sites must not reach the relay. */
export function isAllowedOrigin(request: IncomingMessage, allowed: readonly string[] = []): boolean {
  const { origin, host } = request.headers
  return !origin || origin === `http://${host}` || origin === `https://${host}` || allowed.includes(origin)
}
