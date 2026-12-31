import { gzipSync } from 'node:zlib'
import { resolve, extname, sep } from 'node:path'
import { randomUUID, generateKeyPairSync, sign } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { WebSocketServer, WebSocket } from 'ws'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import * as Y from 'yjs'
import { fileURLToPath } from 'node:url'
import { canAddProjectFile, isProjectPath, maxProjectFiles, maxProjectLength, sampleFiles } from './project-files.ts'
import type { ProjectFolder } from './project-folder.ts'
import { isPreviewFile, parsePreviewEvent, parsePreviewState, type PreviewState } from './preview-protocol.ts'

type Role = 'host' | 'reader' | 'writer'
export type Credentials = { session: string; token: string; id: string }
type RelativePositionJSON = ReturnType<typeof Y.relativePositionToJSON>
type CursorPosition = { anchor: RelativePositionJSON; head: RelativePositionJSON }
type ClientMessage =
  | { type: 'hello'; session: string; token: string; presence?: 'batched' }
  | { type: 'update'; update: string; sequence: number }
  | { type: 'create-file'; file: string }
  | { type: 'request-write' }
  | { type: 'permission'; id: string; role: 'reader' | 'writer' }
  | { type: 'cursor'; file: string; cursor: CursorPosition }
  | { type: 'signal'; to: string; description: unknown }
  | { type: 'preview'; preview: unknown }
  | { type: 'preview-close'; id: string }
  | { type: 'preview-event'; event: unknown }
  | { type: 'preview-request'; file: string }
  | { type: 'ping' }
type ServerMessage = Record<string, unknown> & { type: string }
type PublishedCursor = { type: 'cursor'; id: string; file: string; cursor: CursorPosition; sequence: number }
type Participant = { id: string; token: string; name: string; role: Role; color: string; requested: boolean; socket?: WebSocket; cursor?: PublishedCursor }
type Session = { id: string; doc: Y.Doc; files: string[]; members: Map<string, Participant>; touched: number; preview?: PreviewState; development?: boolean; presence?: ReturnType<typeof setTimeout>; changes?: ReturnType<typeof publicMember>[]; snapshots?: Map<WebSocket, Participant>; snapshotTimer?: ReturnType<typeof setTimeout> }
export type CreateOptions = { idleMs?: number; maxMembers?: number; maxSessions?: number; development?: boolean; /** Backs the development session; other sessions stay in memory. */ folder?: ProjectFolder }

declare module 'ws' {
  interface WebSocket { alive?: boolean; batchedPresence?: boolean }
}

export const encode = (data: Uint8Array): string => Buffer.from(data).toString('base64')
export const decode = (data: unknown): Uint8Array => {
  if (typeof data !== 'string' || data.length > 1_400_000) throw new Error('Invalid update')
  return new Uint8Array(Buffer.from(data, 'base64'))
}
// A permutation of 24-bit RGB values: no repeats within the participant limit.
const color = (index: number): string => '#' + ((0xd32f2f + index * 0x9e3779) % 0x1000000).toString(16).padStart(6, '0')
const publicMember = (p: Participant) => ({ id: p.id, name: p.name, role: p.role, color: p.color, online: !!p.socket, requested: p.requested })
const send = (socket: WebSocket | undefined, message: ServerMessage | Buffer, binary = false): void => {
  if (socket?.readyState !== WebSocket.OPEN) return
  if (socket.bufferedAmount > 2_000_000) return socket.close(1013, 'Slow consumer; reconnect for snapshot')
  socket.send(Buffer.isBuffer(message) ? message : JSON.stringify(message), { binary })
}
export function createCollaboration({ idleMs = 30 * 60_000, maxMembers = 10_001, maxSessions = 100, development = false, folder }: CreateOptions = {}) {
  const keys = generateKeyPairSync('ed25519')
  let developmentSession: string | undefined
  let peerSequence = 0
  const sessions = new Map<string, Session>()
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_400_000 })
  let presenceSequence = 0
  const hostOf = (session: Session): Participant | undefined => [...session.members.values()].find(p => p.role === 'host')
  const compressedPresence = (message: ServerMessage): Buffer => {
    const header = Buffer.alloc(8)
    header.writeDoubleBE(++presenceSequence)
    return Buffer.concat([header, gzipSync(JSON.stringify(message), { level: 1 })])
  }
  const broadcast = (session: Session, message: ServerMessage, except?: WebSocket): void => {
    if (session.snapshots?.size) flushSnapshots(session)
    const data = message.type === 'members' ? compressedPresence(message) : Buffer.from(JSON.stringify(message))
    for (const p of session.members.values()) {
      if (p.socket === except) continue
      if (message.type === 'members' && !p.socket?.batchedPresence) {
        for (const member of message.members as ReturnType<typeof publicMember>[]) send(p.socket, { type: 'member', member })
      } else send(p.socket, data, message.type === 'members')
    }
  }
  const snapshot = (session: Session, participant: Participant, members: ReturnType<typeof publicMember>[], presencePending = false): ServerMessage => ({ type: 'snapshot', peerKey: session.development ? keys.publicKey.export({ format: 'jwk' }) : undefined, session: session.id, update: encode(Y.encodeStateAsUpdate(session.doc)), files: session.files, self: publicMember(participant), members, preview: participant.role === 'host' ? undefined : session.preview, presencePending, cursors: presencePending ? [] : [...session.members.values()].flatMap(p => p.socket && p.cursor ? [p.cursor] : []) })
  // Joining sockets in one burst share a serialized roster instead of each
  // constructing/stringifying the same growing directory. No members are omitted.
  const flushSnapshots = (session: Session): void => {
    clearTimeout(session.snapshotTimer)
    session.snapshotTimer = undefined
    const pending = session.snapshots
    session.snapshots = undefined
    if (!pending?.size) return
    const online = [...session.members.values()].filter(p => p.socket || p.role === 'host')
    const roster = compressedPresence({ type: 'roster', members: online.map(publicMember), cursors: online.flatMap(p => p.socket && p.cursor ? [p.cursor] : []) })
    for (const [socket, participant] of pending) {
      if (participant.socket !== socket) continue
      send(socket, snapshot(session, participant, [], true))
      send(socket, roster, true)
    }
  }
  // Keep full presence, but amortize bursty joins/departures into ordered frames.
  const flushPresence = (session: Session): void => {
    clearTimeout(session.presence)
    session.presence = undefined
    const changes = session.changes
    session.changes = undefined
    if (changes?.length) broadcast(session, { type: 'members', members: changes })
  }
  // Only the host's page executes a preview. Without its connection nobody could
  // answer input, so participants must not keep a preview that looks alive.
  const closePreview = (session: Session, except?: WebSocket): void => {
    if (!session.preview) return
    const { id } = session.preview
    session.preview = undefined
    broadcast(session, { type: 'preview-close', id }, except)
  }
  const publishMember = (session: Session, participant: Participant): void => {
    if (session.members.size <= 32) {
      broadcast(session, { type: 'member', member: publicMember(participant) })
      return
    }
    ;(session.changes ??= []).push(publicMember(participant))
    if (session.changes.length >= 128) flushPresence(session)
    else session.presence ??= setTimeout(() => flushPresence(session), 50)
  }
  let closing = false
  const member = (session: Session, name: unknown, role: Role): Participant => {
    if (session.members.size >= maxMembers) throw new Error('Session participant limit reached')
    const p = { id: randomUUID(), token: randomUUID(), name: String(name || 'Guest').slice(0, 60), role, color: color(session.members.size), requested: false }
    session.members.set(p.token, p)
    session.touched = Date.now()
    return p
  }
  const credentials = (session: Session, p: Participant): Credentials => ({ session: session.id, token: p.token, id: p.id })
  const create = (name: unknown, files: Readonly<Record<string, string>> = sampleFiles): Credentials => {
    if (sessions.size >= maxSessions) throw new Error('Server session limit reached')
    if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('Invalid project')
    const entries = Object.entries(files)
    if (!entries.length || entries.length > maxProjectFiles || JSON.stringify(files).length > maxProjectLength) throw new Error('Project limit: 100 text files / 500 kB')
    const doc = new Y.Doc()
    for (const [path, text] of entries) {
      if (!isProjectPath(path) || typeof text !== 'string') throw new Error('Invalid text file')
      doc.getText(path).insert(0, text.replace(/\r\n?/g, '\n'))
    }
    const session: Session = { id: randomUUID(), doc, files: entries.map(([path]) => path), members: new Map(), touched: Date.now() }
    const host = member(session, name || 'Host', 'host')
    sessions.set(session.id, session)
    return credentials(session, host)
  }
  const join = (id: string, name: unknown): Credentials => {
    const session = sessions.get(id)
    if (!session) throw new Error('Session unavailable or expired')
    return credentials(session, member(session, name, 'reader'))
  }
  const liveDevelopmentSession = (): Session | undefined => developmentSession ? sessions.get(developmentSession) : undefined
  let loading: Promise<Record<string, string>> | undefined
  const joinDevelopment = async (): Promise<Credentials> => {
    if (!development) throw new Error('Development session disabled')
    // The first participants can arrive together and must share one session.
    let files: Record<string, string> | undefined
    if (folder && !liveDevelopmentSession()) files = await (loading ??= folder.load().finally(() => { loading = undefined }))
    if (closing) throw new Error('Server is closing')
    const session = liveDevelopmentSession()
    if (!session) {
      const host = create('user-1', files)
      developmentSession = host.session
      const created = sessions.get(host.session)!
      created.development = true
      folder?.start({
        doc: created.doc,
        files: created.files,
        addFile: file => { created.files.push(file); broadcast(created, { type: 'file', file }) },
        applyUpdate: update => { Y.applyUpdate(created.doc, update); broadcast(created, { type: 'update', update: encode(update) }) },
      })
      return host
    }
    return join(session.id, `user-${session.members.size + 1}`)
  }
  // Only authority-approved payloads may be relayed over untrusted peer channels.
  const relay = (session: Session, participant: Participant, message: ServerMessage): void => {
    if (!session.development) return
    const payload = JSON.stringify({ session: session.id, sender: participant.id, sequence: ++peerSequence, message })
    send(participant.socket, { type: 'peer-relay', payload, signature: sign(null, Buffer.from(payload), keys.privateKey).toString('base64') })
  }
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (socket.alive === false) socket.terminate()
      else { socket.alive = false; socket.ping() }
    }
  }, 30_000)
  heartbeat.unref()
  wss.on('connection', (socket) => {
    socket.alive = true
    socket.on('pong', () => { socket.alive = true })
    let session: Session | undefined, participant: Participant | undefined
    const timeout = setTimeout(() => socket.close(1008, 'Authentication timeout'), 5000)
    socket.on('error', () => {})
    socket.on('message', (raw) => {
      try {
        const message = JSON.parse(raw.toString()) as ClientMessage
        if (!participant) {
          if (message.type !== 'hello') throw new Error('Authenticate first')
          const authenticatedSession = message.session ? sessions.get(message.session) : undefined
          const authenticatedParticipant = authenticatedSession?.members.get(message.token ?? '')
          if (!authenticatedSession || !authenticatedParticipant) throw new Error('Invalid credentials')
          session = authenticatedSession
          participant = authenticatedParticipant
          if (!participant) throw new Error('Invalid credentials')
          clearTimeout(timeout)
          const previous = participant.socket
          participant.socket = socket
          participant.cursor = undefined
          previous?.close(1000, 'Connection replaced')
          if (participant.role === 'host') closePreview(session, socket)
          session.touched = Date.now()
          socket.batchedPresence = message.presence === 'batched'
          if (socket.batchedPresence) {
            ;(session.snapshots ??= new Map()).set(socket, participant)
            session.snapshotTimer ??= setTimeout(() => flushSnapshots(session!), 2)
          } else send(socket, snapshot(session, participant, [...session.members.values()].filter(p => p.socket || p.role === 'host').map(publicMember)))
          publishMember(session, participant)
          return
        }
        if (participant.socket !== socket) throw new Error('Connection replaced')
        if (!session) throw new Error('Session unavailable')
        session.touched = Date.now()
        switch (message.type) {
          case 'signal': {
            if (!session.development || JSON.stringify(message.description).length > 100_000) throw new Error('Invalid signaling')
            const target = [...session.members.values()].find(p => p.id === message.to && p !== participant)
            if (target?.socket) send(target.socket, { type: 'signal', from: participant.id, description: message.description })
            break
          }
          case 'update': {
            if (participant.role === 'reader') throw new Error('Write access required')
            const update = decode(message.update)
            // Validate against a clone: malformed updates never partially mutate authority.
            const probe = new Y.Doc()
            try {
              Y.applyUpdate(probe, Y.encodeStateAsUpdate(session.doc))
              Y.applyUpdate(probe, update)
              if (Y.encodeStateAsUpdate(probe).length > 2_000_000) throw new Error('Project state limit reached')
            } finally { probe.destroy() }
            Y.applyUpdate(session.doc, update)
            if (session.development) folder?.schedule()
            broadcast(session, { type: 'update', update: message.update }, socket)
            relay(session, participant, { type: 'update', update: message.update })
            send(socket, { type: 'ack', sequence: message.sequence })
            break
          }
          case 'create-file': {
            if (participant.role === 'reader') throw new Error('Write access required')
            // Two participants can create the same file at the same time.
            if (session.files.includes(message.file)) break
            if (!canAddProjectFile(session.files, message.file)) throw new Error('Invalid text file')
            session.files.push(message.file)
            if (session.development) folder?.schedule()
            broadcast(session, { type: 'file', file: message.file }, socket)
            break
          }
          case 'request-write':
            if (participant.role === 'reader') {
              flushPresence(session)
              participant.requested = true
              broadcast(session, { type: 'member', member: publicMember(participant) })
            }
            break
          case 'permission': {
            if (participant.role !== 'host') throw new Error('Host approval required')
            const target = [...session.members.values()].find(p => p.id === message.id)
            if (!target || target.role === 'host' || (message.role !== 'reader' && message.role !== 'writer')) throw new Error('Invalid permission change')
            flushPresence(session)
            target.role = message.role
            target.requested = false
            broadcast(session, { type: 'member', member: publicMember(target) })
            break
          }
          case 'cursor': {
            if (typeof message.file !== 'string' || !session.files.includes(message.file) || JSON.stringify(message.cursor).length > 2000) throw new Error('Invalid cursor')
            const cursor: PublishedCursor = { type: 'cursor', id: participant.id, file: message.file, cursor: message.cursor, sequence: ++peerSequence }
            participant.cursor = cursor
            broadcast(session, cursor, socket)
            relay(session, participant, cursor)
            break
          }
          case 'preview': {
            if (participant.role !== 'host') throw new Error('Only the host can share a preview')
            session.preview = parsePreviewState(message.preview, session.files)
            broadcast(session, { type: 'preview', preview: session.preview }, socket)
            break
          }
          case 'preview-close':
            if (participant.role !== 'host') throw new Error('Only the host can share a preview')
            if (session.preview?.id === message.id) closePreview(session, socket)
            break
          case 'preview-event': {
            // Every invited participant may interact with the running page, but
            // only through the preview the host currently shares.
            const event = parsePreviewEvent(message.event)
            if (participant.role === 'host') throw new Error('Invalid preview event')
            if (session.preview?.id !== event.id) break
            send(hostOf(session)?.socket, { type: 'preview-event', from: participant.id, event })
            break
          }
          case 'preview-request':
            if (typeof message.file !== 'string' || !session.files.includes(message.file) || !isPreviewFile(message.file)) throw new Error('Invalid preview file')
            // Readers can watch and interact, but not decide what the host opens.
            if (participant.role === 'writer') send(hostOf(session)?.socket, { type: 'preview-request', from: participant.id, file: message.file })
            break
          case 'ping': send(socket, { type: 'pong' }); break
          default: throw new Error('Unknown message')
        }
      } catch (error) {
        send(socket, { type: 'error', message: error instanceof Error ? error.message : String(error) })
        // Force a fresh authoritative snapshot after rejected edits.
        if (participant) socket.close(1008, 'Rejected operation')
        else socket.close(1008, 'Authentication failed')
      }
    })
    socket.on('close', () => {
      clearTimeout(timeout)
      if (participant?.socket !== socket || !session) return
      participant.socket = undefined
      participant.cursor = undefined
      session.touched = Date.now()
      if (closing) return
      if (participant.role === 'host') closePreview(session)
      publishMember(session, participant)
    })
  })
  const sweep = setInterval(() => {
    for (const [id, session] of sessions) {
      if (Date.now() - session.touched > idleMs && ![...session.members.values()].some(p => p.socket)) {
        sessions.delete(id)
        if (session.development && folder) void folder.stop().finally(() => session.doc.destroy())
        else session.doc.destroy()
      }
    }
  }, Math.min(idleMs, 60_000))
  sweep.unref()
  const assets: Record<string, [string, string]> = { '/workbench-client.js': ['workbench-client.js', 'text/javascript'], '/collaboration.css': ['collaboration.css', 'text/css'], '/transport-worker.js': ['transport-worker.js', 'text/javascript'] }
  const notFound = (res: ServerResponse): void => {
    res.statusCode = 404
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end('Not found')
  }
  // A missing path or a directory is an ordinary 404. Other read failures still fail the request.
  const readAsset = async (file: string): Promise<Buffer | undefined> => {
    try {
      return await readFile(file)
    } catch (error) {
      if (error instanceof Error && ['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
      throw error
    }
  }
  const request = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      if (req.method === 'POST' && ['/api/create', '/api/join', '/api/dev'].includes(path)) {
        if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` && req.headers.origin !== `https://${req.headers.host}`) throw new Error('Origin rejected')
        let body = ''
        for await (const chunk of req) {
          body += chunk
          if (body.length > 600_000) throw new Error('Request too large')
        }
        const input = JSON.parse(body) as { name?: unknown; files?: Record<string, string>; session?: string }
        const result = path === '/api/dev' ? await joinDevelopment() : path === '/api/create' ? create(input.name, input.files) : join(input.session ?? '', input.name)
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(result))
      } else if (req.method === 'GET' && path === '/api/config') {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ development }))
      } else if (req.method === 'GET' && assets[path]) {
        const [file, mime] = assets[path]
        const content = await readAsset(fileURLToPath(new URL(`../../../dist/${file}`, import.meta.url)))
        if (content === undefined) return notFound(res)
        res.setHeader('Content-Type', mime)
        res.end(content)
      } else if (req.method === 'GET' && (path === '/' || path === '/index.html' || path === '/favicon.ico' || path.startsWith('/6803dac/'))) {
        // Only the copied immutable workbench is readable. Local filesystem RPC,
        // shared-process WebSockets and paths outside this artifact stay denied.
        const base = fileURLToPath(new URL('../../../dist/workbench/', import.meta.url))
        const file = resolve(base, path === '/' ? 'index.html' : '.' + decodeURIComponent(path))
        if (!file.startsWith(base.endsWith(sep) ? base : base + sep)) throw new Error('Invalid asset path')
        const mime: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.ico': 'image/x-icon' }
        const content = await readAsset(file)
        if (content === undefined) return notFound(res)
        res.setHeader('Content-Type', mime[extname(file)] ?? 'application/octet-stream')
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
        res.end(content)
      } else {
        notFound(res)
      }
    } catch (error) {
      res.statusCode = 400
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    }
  }
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const origin = req.headers.origin
    if (req.url !== '/collaboration' || (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`)) { socket.destroy(); return }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req))
  }
  const close = async () => {
    closing = true
    for (const session of sessions.values()) { clearTimeout(session.presence); clearTimeout(session.snapshotTimer) }
    clearInterval(sweep)
    clearInterval(heartbeat)
    for (const socket of wss.clients) socket.terminate()
    await new Promise(resolve => wss.close(resolve))
    await folder?.stop()
    for (const session of sessions.values()) session.doc.destroy()
    sessions.clear()
  }
  return { request, upgrade, close, sessions, create, join }
}
