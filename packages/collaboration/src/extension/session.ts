import * as Y from 'yjs'
import { accessChange, accessNotice, participantItems, requestNotice, requests, sessionActions, sessionNotice, statusItem, type AccessChange, type AccessView, type Notice, type NoticeAction, type Phase } from '../access-view.ts'
import { Authority, createProject } from '../authority.ts'
import { localOrigin } from '../binding.ts'
import { RelayConnection, type ConnectionEvent, type Credentials, type Welcome } from '../connection.ts'
import { DocumentSync } from '../document-sync.ts'
import { decodeBytes, encodeBytes, type Cursor, type Member, type Message } from '../messages.ts'
import type { ExtensionMethods, PageMethods, Remote, StartOptions } from '../page-channel.ts'
import { PeerSession } from '../peer-session.ts'
import { isPreviewFile } from '../preview-protocol.ts'
import { PreviewSession } from '../preview-session.ts'
import { canAddProjectFile, maxProjectFiles, maxProjectLength, sampleFiles } from '../project-files.ts'
import { remoteCursors } from './presence.ts'
import { SessionStore } from './session-store.ts'
import type { DocumentEvent, Workbench } from './workbench.ts'

type Selection = Extract<DocumentEvent, { type: 'selection' }>
type SavedCredentials = Credentials & { name: string }
const credentialsKey = 'collaboration.credentials', previewKey = 'collaboration.preview'
const levels = ['off', 'info', 'debug', 'trace']
const unavailable = new Set(['Session unavailable or expired', 'Invalid credentials'])

// Traces describe messages without copying document or preview contents.
function describe(message: Message): unknown {
  if (message.type === 'update' || message.type === 'snapshot') return { bytes: message.update.length, sequence: message.sequence }
  if (message.type === 'preview') return { file: message.preview.file, revision: message.preview.revision }
  if (message.type === 'preview-event') return { method: message.event.method }
  return message
}
function parseCredentials(value: string | undefined): SavedCredentials | undefined {
  try {
    const { session, token, id, name } = JSON.parse(value ?? '')
    return [session, token, id].every(item => typeof item === 'string') ? { session, token, id, name: String(name) } : undefined
  } catch { return undefined }
}

/**
 * One participant of a session. It owns the shared document, talks to the relay
 * and to the editors, and decides what the user is told. The participant who
 * hosts also runs the authority, so no server needs to understand the project.
 */
export class Session {
  private readonly workbench: Workbench
  private readonly page: Remote<PageMethods>
  private readonly options: StartOptions
  private readonly connection: RelayConnection
  private readonly sync: DocumentSync
  private readonly preview: PreviewSession
  private readonly peers: PeerSession

  private phase: Phase = 'idle'
  private credentials: SavedCredentials | undefined
  private owner = ''
  private ownerOnline = false
  private authority: Authority | undefined
  private entering: { resolve: (welcome: Welcome) => void; reject: (error: Error) => void } | undefined
  /** Events that arrive while the host restores the project. */
  private backlog: ConnectionEvent[] | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  /** Until the next snapshot, messages belong to a state that this participant does not have. */
  private outdated = true
  private generation = 0
  private workspace = ''
  private workspaceTail: Promise<unknown> = Promise.resolve()

  private doc: Y.Doc | undefined
  private self: Member | undefined
  private connected = false
  private sequence = 0
  private files: string[] = []
  private readonly members = new Map<string, Member>()
  private readonly cursors = new Map<string, Cursor>()
  private readonly pending = new Set<number>()
  private readonly localFiles = new Set<string>()
  private readonly unwritten = new Set<string>()
  private readonly saved = new Set<string>()
  private writing = false

  private readonly selections = new Map<number, Selection>()
  private visible: number[] = []
  private active = 0
  private currentFile = ''
  private published: { file: string; anchor: Y.RelativePosition; head: Y.RelativePosition } | undefined
  private presenceTimer: ReturnType<typeof setTimeout> | undefined

  private accessShown = false
  private sessionShown = false
  private change: AccessChange | undefined
  private info: Notice | undefined
  private status = ''
  private readOnly: boolean | undefined
  private readonly dismissed = new Set<string>()
  private readonly arrivals = new Set<string>()
  private readonly lines: string[] = []
  private logLevel: string

  constructor(workbench: Workbench, page: Remote<PageMethods>, options: StartOptions) {
    this.workbench = workbench
    this.page = page
    this.options = options
    this.logLevel = levels.includes(options.logLevel) ? options.logLevel : 'info'
    this.connection = new RelayConnection(options.relay, event => this.handleConnection(event))
    this.sync = new DocumentSync({
      applyEdits: (file, version, edits) => workbench.applyEdits(file, version, edits),
      onError: error => this.fail(error),
      onSynced: () => { this.publishCursor(); this.showPresence() },
    })
    this.preview = new PreviewSession({
      invoke: workbench.execute, send: message => this.send(message), log: (level, event, detail) => this.log(level, event, detail),
      remember: file => { options.preview = file; void page.remember(previewKey, file) },
      recall: () => options.preview,
    })
    this.peers = new PeerSession({
      reset: self => { void page.resetPeers(self) },
      peer: (id, online) => { void page.peer(id, online) },
      send: data => { void page.sendToPeers(data) },
      receive: message => this.receive(message),
      log: event => this.log('debug', event),
    })
  }

  /** Once the workbench is ready for a change of its folder. */
  start(): void {
    const { credentials, development, invitation, session } = this.options
    void this.workbench.clearLog()
    this.refresh()
    if (development) {
      if (session) this.join(session, '').catch(this.failed('join the project')).catch(console.error)
      return
    }
    void SessionStore.deleteOld().catch(() => {})
    const saved = parseCredentials(credentials)
    if (saved && (!invitation || saved.session === invitation)) {
      this.credentials = saved
      this.setPhase('connecting')
      this.connection.resume(saved)
      return
    }
    if (credentials && !saved) void this.page.remember(credentialsKey, '')
    if (invitation) this.inform('You are invited to a shared project. You can read it right away and ask for write access.', [{ id: 'Join project', label: 'Join' }])
  }

  readonly methods: ExtensionMethods = {
    action: (id, args) => this.action(id, args),
    snapshot: () => this.snapshot(),
    dismissNotice: key => {
      if (key === 'access') this.accessShown = false
      else if (key === 'session') this.sessionShown = false
      else if (key === 'info') this.info = undefined
      else this.dismissed.add(key.slice('request:'.length))
      this.refresh()
    },
    typed: () => this.editBlocked(),
    visibleEditors: uids => {
      const opened = uids.find(uid => !this.visible.includes(uid))
      this.visible = uids
      if (opened !== undefined) this.active = opened
      else if (!uids.includes(this.active) && uids.length) [this.active] = uids
      this.publishCursor()
      this.showPresence()
    },
    // Negotiation starts before the editor is open.
    signal: (to, description) => { if (!this.outdated) this.connection.send([to], { type: 'signal', description }) },
    peerData: (from, data) => this.peers.receive(from, data),
    peerLog: event => this.log('debug', event),
  }
  notifyPreview(kind: string, payload: unknown): void { this.preview.notify(kind, payload) }

  /** What the native editors report, in order. */
  documents(events: readonly DocumentEvent[]): void {
    for (const event of events) {
      switch (event.type) {
        case 'open':
          this.sync.opened(event.file, event.version, event.text)
          this.share(event.file)
          break
        case 'change':
          this.sync.changed(event.file, event.version, event.edit)
          break
        case 'close':
          this.sync.closed(event.file)
          for (const [uid, { file }] of this.selections) if (file === event.file) this.selections.delete(uid)
          break
        case 'selection': {
          const previous = this.selections.get(event.uid)
          this.selections.set(event.uid, event)
          if (previous && !event.moved && (previous.version !== event.version || String(previous.selections) !== String(event.selections))) this.active = event.uid
          this.publishCursor()
          break
        }
        case 'blocked': this.editBlocked(); break
      }
    }
    this.showPresence()
  }

  // ---- Connection

  /** Sent by the participant; the host answers its own messages without the relay. */
  send(message: Message): void {
    if (!this.connected || !this.ownerOnline) return
    this.log('trace', `send ${message.type}`, describe(message))
    this.transmit(message)
  }
  private transmit(message: Message): void {
    const { authority, credentials } = this
    if (authority && credentials) authority.receive(credentials.id, message)
    else this.connection.send('owner', message)
  }
  private hello(): void {
    this.outdated = true
    this.transmit({ type: 'hello', name: this.credentials?.name, requested: this.self?.role === 'reader' && this.self.requested })
  }
  private enter(connect: () => void): Promise<Welcome> {
    return new Promise((resolve, reject) => {
      this.entering = { resolve, reject }
      connect()
    })
  }
  /** Runs while other events wait, so that the project is complete before anybody asks for it. */
  private async prepare(work: () => Promise<void>): Promise<void> {
    this.backlog = []
    try { await work() }
    finally {
      const events = this.backlog ?? []
      this.backlog = undefined
      for (const event of events) this.handleConnection(event)
    }
  }

  private handleConnection(event: ConnectionEvent): void {
    if (this.backlog && event.type !== 'disconnected' && event.type !== 'replaced') { this.backlog.push(event); return }
    switch (event.type) {
      case 'welcome': this.welcome(event.welcome); break
      case 'joined': this.authority?.joined(event.id); break
      case 'left': this.authority?.left(event.id); break
      case 'owner': this.ownerChanged(event.online); break
      case 'message':
        if (event.message.type === 'signal') { if (!this.outdated) void this.page.acceptSignal(event.from, event.message.description) }
        else if (this.authority) this.authority.receive(event.from, event.message)
        // Only the authority may change the project. The relay vouches for the sender.
        else if (event.from === this.owner) this.receive(event.message)
        break
      case 'error': this.rejected(event.message); break
      case 'transport-error': this.log('info', 'Transport error'); break
      case 'replaced':
        this.end('replaced')
        this.log('info', 'Session opened in another window; editing paused here')
        break
      case 'disconnected': {
        const { entering } = this
        this.entering = undefined
        this.backlog = undefined
        if (entering) { entering.reject(new Error('The collaboration server cannot be reached')); return }
        this.disconnect()
        this.log('info', 'Disconnected; editing paused')
        if (!this.credentials) return
        this.setPhase('offline')
        this.reconnectTimer = setTimeout(() => { if (this.credentials) this.connection.resume(this.credentials) }, 1500)
      }
    }
  }
  private welcome(welcome: Welcome): void {
    const { entering } = this
    this.owner = welcome.owner
    this.ownerOnline = welcome.ownerOnline
    if (entering) {
      this.entering = undefined
      entering.resolve(welcome)
      return
    }
    if (welcome.id !== welcome.owner) { this.follow(); return }
    void this.prepare(async () => {
      if (!this.authority) await this.restore(welcome)
      // Before the greetings of those who noticed the return already.
      this.authority?.connected(welcome.online ?? [])
    }).then(() => { if (this.authority) this.hello() }, error => { this.fail(error); this.rejected('Session unavailable or expired') })
  }
  private follow(): void {
    if (this.ownerOnline) this.hello()
    else if (!this.doc) { this.sessionShown = true; this.setPhase('waiting') }
    else this.ownerChanged(false)
  }
  private ownerChanged(online: boolean): void {
    if (this.authority) return
    this.ownerOnline = online
    if (online) { this.hello(); return }
    this.log('info', 'Host offline; editing paused')
    if (this.options.development) this.setPhase('offline')
    else {
      const host = this.members.get(this.owner)
      if (host) this.members.set(host.id, { ...host, online: false })
      this.cursors.delete(this.owner)
      this.preview.receive({ type: 'preview-close' })
    }
    this.refresh()
    this.showPresence()
  }
  private rejected(reason: string): void {
    const { entering } = this
    if (entering) { this.entering = undefined; this.connection.close(); entering.reject(new Error(reason)); return }
    this.log('info', 'Server rejected operation', { reason })
    if (unavailable.has(reason)) this.end('ended')
  }
  private disconnect(): void {
    clearTimeout(this.reconnectTimer)
    this.connected = false
    this.outdated = true
    this.ownerOnline = false
    this.generation++
    this.sync.attach(undefined)
    this.peers.reset()
  }
  /** The session continues without this window, or not at all. */
  private end(phase: 'replaced' | 'ended'): void {
    this.connection.close()
    this.disconnect()
    this.credentials = undefined
    this.authority?.dispose()
    this.authority = undefined
    if (phase === 'ended') void this.page.remember(credentialsKey, '')
    this.setPhase(phase)
    void this.preview.leave()
  }

  // ---- Hosting and joining

  private async host(name: string, files: Record<string, string>): Promise<void> {
    const project = createProject(files)
    await this.connect(name, () => this.connection.create(), async welcome => {
      let store: SessionStore | undefined = new SessionStore(welcome.session)
      try {
        await store.session({ files: project.files, members: [] })
        await store.update(Y.encodeStateAsUpdate(project.doc))
      } catch (error) {
        store = undefined
        this.log('info', 'The session ends when this window is reloaded, because it cannot be stored', String(error))
      }
      this.authority = this.createAuthority(welcome, project, store)
    })
  }
  private async restore(welcome: Welcome): Promise<void> {
    const saved = await SessionStore.load(welcome.session)
    if (!saved) throw new Error('The stored project is missing')
    const doc = new Y.Doc()
    doc.transact(() => { for (const update of saved.updates) Y.applyUpdate(doc, update) })
    this.authority = this.createAuthority(welcome, { doc, files: saved.files, members: saved.members }, new SessionStore(welcome.session))
  }
  private createAuthority(welcome: Welcome, project: ConstructorParameters<typeof Authority>[0], store: SessionStore | undefined): Authority {
    const own = welcome.id
    return new Authority(project, {
      session: welcome.session, host: own, store,
      send: (to, message, except) => {
        if (to === 'all' ? except !== own : to.includes(own)) queueMicrotask(() => { if (this.credentials?.id === own) this.receive(message) })
        const others = to === 'all' ? to : to.filter(id => id !== own)
        if (others.length) this.connection.send(others, message, except === own ? undefined : except)
      },
    })
  }
  private join(session: string, name: string): Promise<void> {
    return this.connect(name, () => this.connection.join(session), async () => {})
  }
  private async connect(name: string, connect: () => void, prepare: (welcome: Welcome) => Promise<void>): Promise<void> {
    if (this.credentials) await this.leave()
    this.setPhase('connecting')
    try {
      const welcome = await this.enter(connect)
      this.credentials = { session: welcome.session, token: welcome.token, id: welcome.id, name }
      this.self = undefined; this.change = undefined; this.info = undefined; this.sessionShown = false
      this.dismissed.clear()
      await this.prepare(() => prepare(welcome))
    } catch (error) {
      if (this.phase === 'connecting') this.setPhase('idle')
      throw error
    }
    // A reloaded page of a development session is a new participant.
    if (!this.options.development) void this.page.remember(credentialsKey, JSON.stringify(this.credentials))
    if (this.authority) { this.authority.connected([]); this.hello() }
    else this.follow()
  }
  private async leave(): Promise<void> {
    const { credentials, authority } = this
    this.connection.close()
    this.disconnect()
    this.credentials = undefined
    this.authority = undefined
    authority?.dispose()
    if (authority && credentials) await SessionStore.delete(credentials.session).catch(() => {})
    void this.page.remember(credentialsKey, '')
    this.doc?.destroy()
    this.doc = undefined; this.self = undefined; this.info = undefined; this.workspace = ''
    this.cursors.clear(); this.members.clear(); this.pending.clear(); this.files = []
    this.setPhase('idle')
    this.showPresence()
    await this.preview.leave()
    await this.workbench.closeEditors()
  }

  // ---- Messages of the authority

  private receive(message: Message): void {
    if (this.outdated && message.type !== 'snapshot' && message.type !== 'error') return
    if (message.type === 'peer-relay') { this.peers.relay(message as any); return }
    this.log('trace', `receive ${message.type}`, describe(message))
    switch (message.type) {
      case 'snapshot': void this.open(message).catch(error => this.fail(error)); break
      case 'update': if (this.doc) Y.applyUpdate(this.doc, decodeBytes(message.update), 'remote'); break
      case 'file': this.addFile(message.file); break
      case 'ack': this.pending.delete(message.sequence); break
      case 'roster':
        this.members.clear()
        for (const cursor of message.cursors) this.cursors.set(cursor.id, cursor)
        this.membersChanged(message.members)
        break
      case 'members': this.membersChanged(message.members); break
      case 'member': this.membersChanged([message.member]); break
      case 'preview': case 'preview-close': case 'preview-event': case 'preview-request': this.preview.receive(message); break
      case 'cursor':
        if (message.sequence > (this.cursors.get(message.id)?.sequence ?? -1)) { this.cursors.set(message.id, message as Cursor); this.showPresence() }
        break
      case 'error': this.rejected(message.message)
    }
  }
  private membersChanged(changes: Member[]): void {
    const couldWrite = this.canWrite(), before = this.self
    for (const member of changes) {
      const previous = this.members.get(member.id)
      if (previous ? previous.online !== member.online : member.online) this.peers.member(member)
      this.members.set(member.id, member)
      if (!member.online) this.cursors.delete(member.id)
      if (member.id === this.self?.id) this.self = member
    }
    const changed = accessChange(before, this.self)
    // Before the first connection completes, the snapshot decides what is shown.
    if (this.phase === 'online' && (changed || (this.self?.requested && !before?.requested))) { this.change = changed; this.accessShown = true }
    this.refresh()
    if (!couldWrite) this.shareOpen()
    this.showPresence()
    this.log('info', 'Participants changed', { count: changes.length })
  }
  private async open(message: Message): Promise<void> {
    const generation = ++this.generation, session = this.credentials?.session
    if (!session) return
    this.connected = false
    this.outdated = false
    this.doc?.destroy()
    const doc = this.doc = new Y.Doc()
    Y.applyUpdate(doc, decodeBytes(message.update))
    if (this.pending.size) this.log('info', 'Reconnected to authority; unacknowledged edits may have been discarded', { count: this.pending.size })
    // The role can change while this participant is disconnected.
    this.change = accessChange(this.self, message.self)
    this.pending.clear(); this.cursors.clear(); this.localFiles.clear(); this.unwritten.clear()
    this.self = message.self
    this.files = [...message.files]
    this.published = undefined
    this.peers.reset({ peerKey: message.peerKey, self: message.self.id, session })
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'remote') return
      const sequence = ++this.sequence
      this.pending.add(sequence)
      this.send({ type: 'update', update: encodeBytes(update), sequence })
    })
    doc.on('afterTransaction', transaction => {
      for (const file of this.files) {
        const text = doc.getText(file)
        if (!transaction.changed.has(text as any)) continue
        if (transaction.origin !== localOrigin) this.sync.refresh(file)
        this.save(file)
        this.preview.fileChanged(file, text.toString())
      }
    })
    this.refresh()
    const isCurrent = (): boolean => generation === this.generation && !!this.credentials
    const texts = Object.fromEntries(this.files.map(file => [file, doc.getText(file).toString()]))
    const reopened = this.workspace === session
    if (reopened) for (const file of this.files) this.save(file)
    else {
      const opened = this.workspaceTail.catch(() => {}).then(() => isCurrent() ? this.workbench.openProject(texts) : undefined)
      this.workspaceTail = opened
      await opened
      if (!isCurrent()) return
      this.workspace = session
      this.saved.clear()
      for (const file of Object.keys(texts)) this.saved.add(file)
      // Changes that arrived meanwhile.
      for (const file of this.files) if (texts[file] !== doc.getText(file).toString()) this.save(file)
    }
    if (!this.files.includes(this.currentFile)) [this.currentFile] = this.files
    this.sync.attach(doc, file => this.files.includes(file))
    const opening = reopened ? Promise.resolve() : this.workbench.openFile(this.currentFile).catch(error => this.fail(error))
    void this.preview.start(message.self.role, this.files, message.preview, opening)
    await opening
    if (!isCurrent()) return
    this.connected = true
    this.setPhase('online')
    this.shareOpen()
    this.publishCursor()
    this.showPresence()
    this.preview.republish()
    this.log('info', 'Joined collaboration', { role: this.self?.role, files: this.files.length })
  }

  // ---- Files

  /** Files that are opened later, and the HTML preview, read the text from the file system of the workbench. */
  private save(file: string): void {
    this.unwritten.add(file)
    if (this.writing) return
    this.writing = true
    void this.write().finally(() => { this.writing = false })
  }
  private async write(): Promise<void> {
    let created = false
    for (let [file] = this.unwritten; file !== undefined; [file] = this.unwritten) {
      this.unwritten.delete(file)
      // A session that is opening writes all files itself.
      const text = this.doc?.getText(file).toString()
      if (text === undefined || !this.workspace) continue
      created ||= !this.saved.has(file)
      this.saved.add(file)
      await this.workbench.writeFile(file, text).catch(error => this.fail(error))
    }
    if (created) await this.workbench.refreshExplorer().catch(error => this.fail(error))
  }
  private addFile(file: string): void {
    if (!this.doc || this.files.includes(file)) return
    this.files.push(file)
    this.localFiles.delete(file)
    this.save(file)
    this.preview.fileAdded(this.self!.role, this.files, file)
    this.sync.refresh(file)
  }
  private keepLocal(file: string, reason: string): void {
    if (this.localFiles.has(file)) return
    this.localFiles.add(file)
    this.log('info', 'File is not shared', { file, reason })
    this.inform(`${file} is not shared. ${reason}. Only you can see it.`)
  }
  // The Explorer creates files in the memory file system of this window. Writers
  // add them to the project as soon as they are opened, before any cursor or edit
  // refers to them.
  private share(file: string): void {
    const text = this.sync.textOf(file)
    if (text === undefined || !this.doc || this.files.includes(file) || !this.canWrite()) return
    if (!canAddProjectFile(this.files, file)) { this.keepLocal(file, this.files.length < maxProjectFiles ? 'Unsupported path' : `Project limit: ${maxProjectFiles} text files`); return }
    if (text.includes('\0') || text.length > maxProjectLength) { this.keepLocal(file, 'Unsupported content'); return }
    this.files.push(file)
    this.localFiles.delete(file)
    this.saved.add(file)
    this.send({ type: 'create-file', file })
    const shared = this.doc.getText(file)
    if (text && !shared.length) this.doc.transact(() => shared.insert(0, text), localOrigin)
    this.preview.fileAdded(this.self!.role, this.files, file)
    this.log('info', 'File added to the project', { file })
    this.sync.refresh(file)
  }
  private shareOpen(): void { for (const { file } of this.selections.values()) this.share(file) }

  // ---- Presence

  private publishCursor(): void {
    const selection = this.selections.get(this.active)
    if (!selection) return
    const { file, version, selections } = selection
    this.currentFile = file
    if (!this.connected || !this.files.includes(file) || !this.sync.isSynced(file, version)) return
    const [anchorRow, anchorColumn, headRow, headColumn] = selections
    const at = (position: Y.RelativePosition): string => String(this.sync.position(file, position))
    // Edits of others move the cursor as well, without a new position in the document.
    if (this.published?.file === file && at(this.published.anchor) === `${anchorRow},${anchorColumn}` && at(this.published.head) === `${headRow},${headColumn}`) return
    const anchor = this.sync.relativePosition(file, anchorRow, anchorColumn)!, head = this.sync.relativePosition(file, headRow, headColumn)!
    this.published = { file, anchor, head }
    this.send({ type: 'cursor', file, cursor: { anchor: Y.relativePositionToJSON(anchor), head: Y.relativePositionToJSON(head) } })
  }
  /** Many changes can arrive together. The page needs only the last state. */
  private showPresence(): void {
    this.presenceTimer ??= setTimeout(() => {
      this.presenceTimer = undefined
      void this.page.presence(this.visible.flatMap(uid => {
        const editor = this.selections.get(uid)
        return editor ? [{ uid, view: editor.view, cursors: this.doc ? remoteCursors(this.sync, editor.file, this.cursors.values(), this.members) : [] }] : []
      }))
    }, 0)
  }

  // ---- What the user sees

  private canWrite(): boolean { return this.connected && this.ownerOnline && (this.self?.role === 'host' || this.self?.role === 'writer') }
  private log(level: string, event: string, detail?: unknown): void {
    if (levels.indexOf(level) > levels.indexOf(this.logLevel)) return
    const line = `${new Date().toISOString()} [${level}] ${event}${detail ? ` ${JSON.stringify(detail)}` : ''}`
    this.lines.push(line)
    if (this.lines.length > 300) this.lines.shift()
    this.workbench.log(line)
  }
  private fail(error: unknown): void {
    console.error(error)
    this.log('info', 'Collaboration error', String(error))
  }
  private view(): AccessView {
    for (const id of this.arrivals) if (!this.members.get(id)?.requested) this.arrivals.delete(id)
    for (const member of this.members.values()) if (member.requested) this.arrivals.add(member.id)
    return { phase: this.phase, development: this.options.development, hostAway: !this.ownerOnline, self: this.self, members: [...this.members.values()], arrivals: [...this.arrivals] }
  }
  private setPhase(next: Phase): void {
    if (next === 'online') { this.accessShown = !!this.change; this.sessionShown = false }
    else if (next === 'replaced' || next === 'ended') { this.accessShown = false; this.sessionShown = true }
    this.phase = next
    this.refresh()
  }
  private inform(text: string, actions: NoticeAction[] = []): void {
    this.info = { key: 'info', text, actions, ...(actions.length ? {} : { timeout: 10_000 }) }
    this.refresh()
  }
  // Called for every blocked edit, so holding a key must not repeat the message.
  private editBlocked(): void {
    if (this.canWrite() || this.phase === 'idle' || this.phase === 'connecting') return
    if (this.phase === 'replaced' || this.phase === 'ended' || this.phase === 'waiting') this.sessionShown = true
    else if (this.accessShown) { const notice = accessNotice(this.view(), this.change); if (notice) void this.page.extendNotice(notice) }
    else { this.accessShown = true; this.change = undefined }
    this.refresh()
  }
  private refresh(): void {
    const view = this.view(), writable = this.canWrite()
    const waiting = new Set(requests(view).map(member => member.id))
    // A person who asks again is shown again.
    if (view.phase === 'online') for (const id of this.dismissed) if (!waiting.has(id)) this.dismissed.delete(id)
    const access = this.accessShown ? accessNotice(view, this.change) : undefined
    if (!access) this.accessShown = false
    const notices = [requestNotice(view, this.dismissed), access, this.sessionShown ? sessionNotice(view) : undefined, this.info].filter(notice => !!notice)
    void this.page.update({ connected: this.connected, writable, mirrorsPreview: this.preview.mode === 'guest', notices })
    if (this.readOnly === writable || this.readOnly === undefined) {
      this.readOnly = !writable
      void this.workbench.setReadOnly(!writable).catch(error => this.fail(error))
    }
    const item = statusItem(view), next = JSON.stringify(item)
    if (next === this.status) return
    this.status = next
    void this.workbench.setStatus(item).catch(console.error)
  }
  snapshot(): unknown {
    const { connected, credentials, currentFile, doc, files, lines, members, options, pending, preview, self } = this
    return {
      connected, self, members: [...members.values()], invitation: credentials ? `${options.origin}/#${credentials.session}` : '', files, currentFile,
      texts: Object.fromEntries(files.map(file => [file, doc?.getText(file).toString()])), log: lines.join('\n'), pending: pending.size,
      preview: { mode: preview.mode, published: preview.published, mirror: preview.mirror },
    }
  }

  // ---- Actions

  private failed(task: string): (error: unknown) => never {
    return error => {
      this.inform(`Could not ${task}. ${error instanceof Error ? error.message : String(error)}.`)
      throw error
    }
  }
  async action(id?: string, args: any = {}): Promise<void> {
    if (!id) {
      const choices: NoticeAction[] = this.credentials ? sessionActions(this.view(), { preview: this.files.some(isPreviewFile) }) : ['Host project', 'Host folder', 'Join project'].map(id => ({ id, label: id }))
      const choice: NoticeAction | undefined = await this.workbench.pick(choices)
      if (!choice) return
      id = choice.id
      args = choice.args ?? args
    }
    const { self } = this
    switch (id) {
      case 'Host project': case 'Host folder': case 'Join project': {
        const name = args.name ?? await this.workbench.input('Your name', 'Collaborator')
        if (!name) return
        if (id === 'Join project') {
          const session = args.session ?? (this.options.invitation || await this.workbench.input('Invitation UUID'))
          if (session) await this.join(session, name).catch(this.failed('join the project'))
        } else {
          const files = args.files ?? (id === 'Host folder' ? await this.page.readFolder().catch(this.failed('read the folder')) : undefined)
          if (files || id === 'Host project') await this.host(name, files ?? sampleFiles).catch(this.failed('host the project'))
        }
        break
      }
      case 'Participants': {
        const selected = await this.workbench.pick(participantItems(this.view()))
        const member = this.members.get(selected?.id)
        if (self?.role === 'host' && member && member.id !== self.id) this.send({ type: 'permission', id: member.id, role: member.role === 'writer' ? 'reader' : 'writer' })
        break
      }
      case 'Permission': if (self?.role === 'host') this.send({ type: 'permission', id: args.id, role: args.role }); break
      case 'Request write access':
        // The host gets the request with the next greeting.
        if (this.phase === 'online' && !this.ownerOnline && self?.role === 'reader') this.membersChanged([{ ...self, requested: true }])
        else this.send({ type: 'request-write' })
        break
      case 'Open HTML preview': {
        const file = args.file ?? (isPreviewFile(this.currentFile) ? this.currentFile : this.files.find(isPreviewFile))
        if (file) await this.preview.open(file)
        break
      }
      case 'Copy invitation': {
        if (!this.credentials) break
        const invitation = `${this.options.origin}/#${this.credentials.session}`
        // Browsers offer no clipboard to pages from other machines without HTTPS.
        const copied = await this.page.copy(invitation)
        this.inform(copied ? 'Invitation copied. People who open the link can read the project and ask for write access.' : `Copy this invitation: ${invitation}`)
        break
      }
      case 'Log verbosity': {
        const selected = args.level ?? await this.workbench.pick(levels.map(label => ({ label })))
        if (selected) { this.logLevel = typeof selected === 'string' ? selected : selected.label; void this.page.rememberLogLevel(this.logLevel) }
        break
      }
      case 'Clear output': this.lines.length = 0; await this.workbench.clearLog(); break
      case 'Show Output': await this.workbench.showLog(); break
      case 'Download file': {
        const file = this.currentFile
        const text = this.files.includes(file) ? this.doc?.getText(file).toString() : this.sync.textOf(file)
        if (text !== undefined) await this.page.download(file.split('/').at(-1)!, text)
        break
      }
      case 'Leave': await this.leave(); break
      default: throw new Error(`Unknown collaboration action: ${id}`)
    }
  }
}
