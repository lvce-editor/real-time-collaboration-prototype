import { decodeFrame, encodeFrame, type Target } from '@lvce-editor/collaboration-relay/frames'
import { decodeMessage, encodeMessage, type Message } from './messages.ts'

export type Credentials = { session: string; token: string; id: string }
export type Welcome = { session: string; id: string; token: string; owner: string; ownerOnline: boolean; online?: string[] }
export type ConnectionEvent =
  | { type: 'welcome'; welcome: Welcome }
  | { type: 'joined' | 'left'; id: string }
  | { type: 'owner'; online: boolean }
  | { type: 'message'; from: string; message: Message }
  | { type: 'error'; message: string }
  | { type: 'disconnected' | 'replaced' | 'transport-error' }
type Hello = { type: 'create' } | { type: 'join'; room: string } | { type: 'resume'; room: string; id: string; token: string }

const maxQueuedMessages = 2048, maxQueuedBytes = 16_000_000

/**
 * One connection to the relay. It works in a web worker and in Node, needs a
 * reliable ordered transport, and reports a silent connection as lost.
 */
export class RelayConnection {
  private readonly url: string
  private readonly emit: (event: ConnectionEvent) => void
  private socket: WebSocket | undefined
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private lastMessage = 0
  private outgoing: Promise<void> | undefined

  constructor(url: string, emit: (event: ConnectionEvent) => void) {
    this.url = url
    this.emit = emit
  }

  create(): void { this.connect({ type: 'create' }) }
  join(room: string): void { this.connect({ type: 'join', room }) }
  resume({ session, id, token }: Credentials): void { this.connect({ type: 'resume', room: session, id, token }) }

  /** `except` leaves one member out of a message to all. */
  send(to: Target, message: Message, except?: string): void {
    const { socket } = this
    if (!socket) return
    const write = (payload: Uint8Array): void => {
      if (this.socket !== socket) return
      if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 8_000_000) socket.send(encodeFrame({ to, except }, payload))
      else this.lost()
    }
    const payload = encodeMessage(message)
    // Compression is asynchronous. Later messages must not overtake it.
    if (payload instanceof Uint8Array && !this.outgoing) { write(payload); return }
    const next: Promise<void> = (this.outgoing ?? Promise.resolve()).then(async () => write(await payload)).catch(() => this.lost())
    this.outgoing = next
    void next.then(() => { if (this.outgoing === next) this.outgoing = undefined })
  }

  close(): void {
    clearInterval(this.heartbeat)
    const { socket } = this
    this.socket = undefined
    this.outgoing = undefined
    socket?.close()
  }

  private lost(): void {
    if (!this.socket) return
    this.close()
    this.emit({ type: 'disconnected' })
  }

  private connect(hello: Hello): void {
    this.close()
    const socket = this.socket = new WebSocket(this.url)
    socket.binaryType = 'arraybuffer'
    const queued = { count: 0, bytes: 0 }
    let incoming: Promise<void> | undefined
    const receive = (event: ConnectionEvent): void => { if (this.socket === socket) this.emit(event) }
    socket.onopen = () => {
      if (this.socket !== socket) return
      this.lastMessage = Date.now()
      socket.send(JSON.stringify(hello))
      this.heartbeat = setInterval(() => {
        if (Date.now() - this.lastMessage > 6000) this.lost()
        else if (socket.readyState === WebSocket.OPEN) socket.send('{"type":"ping"}')
      }, 2000)
    }
    socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (this.socket !== socket) return
      this.lastMessage = Date.now()
      let event: ConnectionEvent | Promise<ConnectionEvent> | undefined
      try {
        if (typeof data === 'string') event = control(JSON.parse(data))
        else {
          const { header, payload } = decodeFrame(new Uint8Array(data))
          const message = decodeMessage(payload), { from } = header
          event = message instanceof Promise ? message.then(message => ({ type: 'message', from, message })) : { type: 'message', from, message }
        }
      } catch {
        // Another member sent it, so it is no reason to give up the connection.
        return
      }
      if (!event) return
      if (!incoming && !(event instanceof Promise)) { receive(event); return }
      const bytes = typeof data === 'string' ? data.length : data.byteLength
      if (++queued.count > maxQueuedMessages || (queued.bytes += bytes) > maxQueuedBytes) { this.lost(); return }
      const decoded = Promise.resolve(event).catch(() => undefined)
      const next: Promise<void> = (incoming ?? Promise.resolve()).then(async () => {
        const event = await decoded
        queued.count--; queued.bytes -= bytes
        if (event) receive(event)
      })
      incoming = next
      void next.then(() => { if (incoming === next) incoming = undefined })
    }
    socket.onclose = ({ reason }) => {
      if (this.socket !== socket) return
      this.close()
      // Reconnecting a replaced connection would evict its successor in turn.
      this.emit({ type: reason === 'Connection replaced' ? 'replaced' : 'disconnected' })
    }
    socket.onerror = () => { if (this.socket === socket) this.emit({ type: 'transport-error' }) }
  }
}

function control(message: any): ConnectionEvent | undefined {
  switch (message.type) {
    case 'welcome': return { type: 'welcome', welcome: { session: message.room, id: message.id, token: message.token, owner: message.owner, ownerOnline: message.ownerOnline, online: message.online } }
    case 'joined': case 'left': return { type: message.type, id: message.id }
    case 'owner': return { type: 'owner', online: message.online }
    case 'error': return { type: 'error', message: message.message }
  }
  return undefined
}
