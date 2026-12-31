import * as Y from 'yjs'
import { decodeBytes, encodeBytes, type Cursor, type Member, type Message, type Role } from './messages.ts'
import { isPreviewFile, parsePreviewEvent, parsePreviewState, type PreviewState } from './preview-protocol.ts'
import { canAddProjectFile, isProjectPath, maxProjectFiles, maxProjectLength } from './project-files.ts'

type Participant = Member & { cursor?: Cursor }
/** What survives a reload of the host. Cursors, previews and connections do not. */
export type SavedMember = Pick<Member, 'id' | 'name' | 'role' | 'color' | 'requested'>
export type SavedSession = { files: string[]; members: SavedMember[]; updates: Uint8Array[] }
/** Changes are stored before anybody is told about them, so that nobody sees an edit that a reload of the host would lose. */
export type AuthorityStore = {
  update: (update: Uint8Array) => Promise<void>
  session: (session: Omit<SavedSession, 'updates'>) => Promise<void>
}
export type AuthorityOptions = {
  session: string
  send: (to: 'all' | readonly string[], message: Message, except?: string) => void
  /** The member who hosts an invitation session. Without it, the first participant becomes the host. */
  host?: string
  /** Names participants user-1, user-2, ... and lets them exchange signed changes directly. */
  development?: boolean
  store?: AuthorityStore
  onChange?: () => void
}

// A permutation of 24-bit RGB values: no repeats within the participant limit.
const colorOf = (index: number): string => '#' + ((0xd32f2f + index * 0x9e3779) % 0x1000000).toString(16).padStart(6, '0')
const publicMember = ({ cursor: _, ...member }: Participant): Member => member

export function createProject(files: unknown): { doc: Y.Doc; files: string[] } {
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('Invalid project')
  const entries = Object.entries(files)
  if (!entries.length || entries.length > maxProjectFiles || JSON.stringify(files).length > maxProjectLength) throw new Error('Project limit: 100 text files / 500 kB')
  for (const [path, text] of entries) if (!isProjectPath(path) || typeof text !== 'string') throw new Error('Invalid text file')
  const doc = new Y.Doc()
  doc.transact(() => { for (const [path, text] of entries) doc.getText(path).insert(0, text.replace(/\r\n?/g, '\n')) })
  return { doc, files: entries.map(([path]) => path) }
}

/**
 * Owns the document, the participants and their permissions. It runs where the
 * project belongs: in the worker of the host, or next to the project folder of a
 * development session. Participants accept project changes only from here.
 */
export class Authority {
  readonly doc: Y.Doc
  readonly files: string[]
  readonly members = new Map<string, Participant>()
  preview: PreviewState | undefined
  private readonly options: AuthorityOptions
  private readonly online = new Set<string>()
  private sequence = 0
  private waiting = new Set<string>()
  private snapshotTimer: ReturnType<typeof setTimeout> | undefined
  private changes: Member[] = []
  private changesTimer: ReturnType<typeof setTimeout> | undefined
  private operations: (() => void | Promise<void>)[] = []
  private busy = false
  private keys: { sign: CryptoKey; jwk: JsonWebKey } | undefined
  private signing: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(project: { doc: Y.Doc; files: string[]; members?: SavedMember[] }, options: AuthorityOptions) {
    this.doc = project.doc
    this.files = project.files
    this.options = options
    for (const member of project.members ?? []) this.members.set(member.id, { ...member, online: false })
  }

  /** Enables direct delivery between participants, see peer-session.ts. */
  async start(): Promise<void> {
    if (!this.options.development) return
    const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
    this.keys = { sign: pair.privateKey, jwk: await crypto.subtle.exportKey('jwk', pair.publicKey) }
  }

  /** Who is connected at the moment. A host who can call this is always among them. */
  connected(ids: readonly string[]): void {
    this.enqueue(() => {
      const present = new Set(this.options.host ? [this.options.host, ...ids] : ids)
      for (const id of [...this.online]) if (!present.has(id)) this.leave(id)
      for (const id of present) this.online.add(id)
    })
  }
  joined(id: string): void { this.enqueue(() => { this.online.add(id) }) }
  left(id: string): void { this.enqueue(() => this.leave(id)) }

  receive(from: string, message: Message): void {
    const reject = (error: unknown): void => {
      this.options.send([from], { type: 'error', message: error instanceof Error ? error.message : String(error) })
      // The participant may already show the rejected change. Start it over.
      if (this.members.has(from)) this.welcome(from)
    }
    this.enqueue(() => {
      try {
        const result = this.handle(from, message)
        return result ? result.catch(reject) : undefined
      } catch (error) { reject(error) }
    })
  }

  /** A change that no participant made, for example in the project folder. It is visible in the document at once. */
  applyUpdate(update: Uint8Array): void {
    Y.applyUpdate(this.doc, update)
    this.broadcast({ type: 'update', update: encodeBytes(update) })
  }
  addFile(file: string): void {
    this.files.push(file)
    this.broadcast({ type: 'file', file })
  }

  dispose(): void {
    this.disposed = true
    this.operations = []
    clearTimeout(this.snapshotTimer); clearTimeout(this.changesTimer)
    this.doc.destroy()
  }

  // Runs one operation after the other. Only waiting for the store makes this asynchronous.
  private enqueue(operation: () => void | Promise<void>): void {
    if (this.disposed) return
    this.operations.push(operation)
    if (!this.busy) void this.drain()
  }
  private async drain(): Promise<void> {
    this.busy = true
    try {
      for (let next = this.operations.shift(); next && !this.disposed; next = this.operations.shift()) {
        const result = next()
        if (result) await result
      }
    } finally { this.busy = false }
  }

  private broadcast(message: Message, except?: string): void {
    // A participant who still waits for the snapshot must not miss this message.
    if (this.waiting.size) this.flushSnapshots()
    this.options.send('all', message, except)
  }
  private async save(): Promise<void> {
    await this.options.store?.session({ files: [...this.files], members: [...this.members.values()].map(({ id, name, role, color, requested }) => ({ id, name, role, color, requested })) })
  }
  private host(): Participant | undefined { return [...this.members.values()].find(member => member.role === 'host') }

  private leave(id: string): void {
    this.online.delete(id)
    this.waiting.delete(id)
    const member = this.members.get(id)
    if (!member?.online) return
    member.online = false
    member.cursor = undefined
    if (member.role === 'host') this.closePreview()
    this.publish(member)
  }

  // Only the host's page executes a preview. Without its connection nobody could
  // answer input, so participants must not keep a preview that looks alive.
  private closePreview(except?: string): void {
    if (!this.preview) return
    const { id } = this.preview
    this.preview = undefined
    this.broadcast({ type: 'preview-close', id }, except)
  }

  private publish(member: Participant): void {
    if (this.members.size <= 32) { this.broadcast({ type: 'member', member: publicMember(member) }); return }
    // Bursts of joins and departures of large sessions are combined in order.
    this.changes.push(publicMember(member))
    if (this.changes.length >= 128) this.flushChanges()
    else this.changesTimer ??= setTimeout(() => this.flushChanges(), 50)
  }
  private flushChanges(): void {
    clearTimeout(this.changesTimer)
    this.changesTimer = undefined
    const members = this.changes
    this.changes = []
    if (members.length && !this.disposed) this.broadcast({ type: 'members', members })
  }

  private welcome(id: string): void {
    this.waiting.add(id)
    this.snapshotTimer ??= setTimeout(() => this.flushSnapshots(), 2)
  }
  // Participants who join together share one roster message instead of each
  // receiving their own copy of the same growing list.
  private flushSnapshots(): void {
    clearTimeout(this.snapshotTimer)
    this.snapshotTimer = undefined
    const ids = [...this.waiting].filter(id => this.online.has(id))
    this.waiting = new Set()
    if (!ids.length || this.disposed) return
    const update = encodeBytes(Y.encodeStateAsUpdate(this.doc))
    for (const id of ids) {
      const member = this.members.get(id)!
      this.options.send([id], { type: 'snapshot', update, files: this.files, self: publicMember(member), development: this.options.development, peerKey: this.keys?.jwk, preview: member.role === 'host' ? undefined : this.preview })
    }
    const present = [...this.members.values()].filter(member => member.online || member.role === 'host')
    this.options.send(ids, { type: 'roster', members: present.map(publicMember), cursors: present.flatMap(member => member.online && member.cursor ? [member.cursor] : []) })
  }

  private async hello(id: string, message: Message): Promise<void> {
    if (!this.online.has(id)) return
    let member = this.members.get(id)
    if (!member) {
      const index = this.members.size, isHost = this.options.host ? id === this.options.host : index === 0
      const name = this.options.development ? `user-${index + 1}` : String(message.name || 'Guest').slice(0, 60)
      member = { id, name, role: isHost ? 'host' : 'reader', color: colorOf(index), online: false, requested: false }
      this.members.set(id, member)
      await this.save()
    }
    member.online = true
    member.cursor = undefined
    // Asked for while the host was away.
    if (message.requested && member.role === 'reader' && !member.requested) { member.requested = true; await this.save() }
    if (member.role === 'host') this.closePreview(id)
    this.welcome(id)
    this.publish(member)
  }

  private handle(from: string, message: Message): void | Promise<void> {
    if (message.type === 'hello') return this.hello(from, message)
    const member = this.members.get(from)
    // Sent before the host returned. The participant starts over with a hello.
    if (!member?.online) return
    const isProjectFile = (file: unknown): file is string => typeof file === 'string' && this.files.includes(file)
    const requireRole = (allowed: boolean, reason: string): void => { if (!allowed) throw new Error(reason) }
    switch (message.type) {
      case 'update': {
        requireRole(member.role !== 'reader', 'Write access required')
        return this.commit(member, message)
      }
      case 'create-file': {
        requireRole(member.role !== 'reader', 'Write access required')
        // Two participants can create the same file at the same time.
        if (this.files.includes(message.file)) return
        if (!canAddProjectFile(this.files, message.file)) throw new Error('Invalid text file')
        this.files.push(message.file)
        const announce = (): void => { this.options.onChange?.(); this.broadcast({ type: 'file', file: message.file }, from) }
        return this.options.store ? this.save().then(announce) : announce()
      }
      case 'request-write':
        if (member.role === 'reader') return this.changeAccess(member, 'reader', true)
        return
      case 'permission': {
        requireRole(member.role === 'host', 'Host approval required')
        const target = this.members.get(message.id)
        if (!target || target.role === 'host' || (message.role !== 'reader' && message.role !== 'writer')) throw new Error('Invalid permission change')
        return this.changeAccess(target, message.role, false)
      }
      case 'cursor': {
        if (!isProjectFile(message.file) || !message.cursor || JSON.stringify(message.cursor).length > 2000) throw new Error('Invalid cursor')
        const cursor: Cursor = { type: 'cursor', id: from, file: message.file, cursor: message.cursor, sequence: ++this.sequence }
        member.cursor = cursor
        this.broadcast(cursor, from)
        this.sign(from, cursor)
        return
      }
      case 'preview':
        requireRole(member.role === 'host', 'Only the host can share a preview')
        this.preview = parsePreviewState(message.preview, this.files)
        this.broadcast({ type: 'preview', preview: this.preview }, from)
        return
      case 'preview-close':
        requireRole(member.role === 'host', 'Only the host can share a preview')
        if (this.preview?.id === message.id) this.closePreview(from)
        return
      case 'preview-event': {
        // Every invited participant may interact with the running page, but
        // only through the preview the host currently shares.
        const event = parsePreviewEvent(message.event)
        requireRole(member.role !== 'host', 'Invalid preview event')
        const host = this.host()
        if (this.preview?.id === event.id && host?.online) this.options.send([host.id], { type: 'preview-event', from, event })
        return
      }
      case 'preview-request': {
        if (!isProjectFile(message.file) || !isPreviewFile(message.file)) throw new Error('Invalid preview file')
        // Readers can watch and interact, but not decide what the host opens.
        const host = this.host()
        if (member.role === 'writer' && host?.online) this.options.send([host.id], { type: 'preview-request', from, file: message.file })
        return
      }
      default: throw new Error('Unknown message')
    }
  }

  private commit(member: Participant, message: Message): void | Promise<void> {
    const update = decodeBytes(message.update)
    // Validate against a copy: a malformed update never partially changes the project.
    const probe = new Y.Doc()
    try {
      Y.applyUpdate(probe, Y.encodeStateAsUpdate(this.doc))
      Y.applyUpdate(probe, update)
      if (Y.encodeStateAsUpdate(probe).length > 2_000_000) throw new Error('Project state limit reached')
    } finally { probe.destroy() }
    const announce = (): void => {
      Y.applyUpdate(this.doc, update)
      this.options.onChange?.()
      const change = { type: 'update', update: message.update }
      this.broadcast(change, member.id)
      this.sign(member.id, change)
      this.options.send([member.id], { type: 'ack', sequence: message.sequence })
    }
    return this.options.store ? this.options.store.update(update).then(announce) : announce()
  }

  private async changeAccess(member: Participant, role: Role, requested: boolean): Promise<void> {
    this.flushChanges()
    member.role = role
    member.requested = requested
    await this.save()
    this.broadcast({ type: 'member', member: publicMember(member) })
  }

  // Participants may pass on only what was accepted here, so it carries a signature.
  private sign(sender: string, message: Message): void {
    const { keys } = this
    if (!keys) return
    const payload = JSON.stringify({ session: this.options.session, sender, sequence: ++this.sequence, message })
    this.signing = this.signing.then(async () => {
      const signature = encodeBytes(new Uint8Array(await crypto.subtle.sign('Ed25519', keys.sign, new TextEncoder().encode(payload))))
      if (!this.disposed) this.options.send([sender], { type: 'peer-relay', payload, signature })
    }).catch(() => {})
  }
}
