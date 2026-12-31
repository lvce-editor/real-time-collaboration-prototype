import { Authority, createProject } from '../authority.ts'
import { RelayConnection, type ConnectionEvent, type Credentials } from '../connection.ts'
import type { ProjectFolder } from '../project-folder.ts'

type Options = { url: string; folder: ProjectFolder; idleMs?: number; onSession: (session: string) => void }

/**
 * Hosts the project of a development session next to its folder. It is a member
 * of the relay room like everybody else, so the relay needs to know nothing
 * about files, and this can run on another machine than the relay.
 */
export class FolderSession {
  private readonly options: Options
  private readonly connection: RelayConnection
  private readonly present = new Set<string>()
  private credentials: Credentials | undefined
  private authority: Authority | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  /** Settles after everything that arrived before was handled. */
  private tail: Promise<void> = Promise.resolve()

  constructor(options: Options) {
    this.options = options
    this.connection = new RelayConnection(options.url, event => {
      this.tail = this.tail.then(() => this.handle(event)).catch(error => console.error('[collaboration]', error))
    })
  }
  start(): void { this.connection.create() }
  text(file: string): string | undefined { return this.authority?.doc.getText(file).toString() }
  /** Writes pending changes to the folder. */
  async close(): Promise<void> {
    this.closed = true
    clearTimeout(this.reconnectTimer); clearTimeout(this.idleTimer)
    this.connection.close()
    await this.tail
    await this.options.folder.stop()
    this.authority?.dispose()
  }

  private async handle(event: ConnectionEvent): Promise<void> {
    const { authority, credentials } = this
    switch (event.type) {
      case 'welcome': {
        const { id, online, session, token } = event.welcome
        if (credentials?.session !== session) await this.open(session)
        this.credentials = { id, session, token }
        this.present.clear()
        for (const member of online ?? []) if (member !== id) this.present.add(member)
        this.authority!.connected([...this.present])
        break
      }
      case 'joined':
        clearTimeout(this.idleTimer)
        this.present.add(event.id)
        authority?.joined(event.id)
        break
      case 'left':
        this.present.delete(event.id)
        authority?.left(event.id)
        if (!this.present.size) this.idleTimer = setTimeout(() => this.renew(), this.options.idleMs ?? 30 * 60_000)
        break
      case 'message': authority?.receive(event.from, event.message); break
      case 'error':
        // The relay was restarted and has forgotten the room.
        if (!this.closed) { this.credentials = undefined; this.connection.create() }
        break
      case 'disconnected':
        if (this.closed) return
        this.reconnectTimer = setTimeout(() => {
          if (this.credentials) this.connection.resume(this.credentials)
          else this.connection.create()
        }, 1000)
    }
  }
  private async open(session: string): Promise<void> {
    const { folder, onSession } = this.options
    if (this.authority) {
      await folder.stop()
      this.authority.dispose()
    }
    const project = createProject(await folder.load())
    const authority = this.authority = new Authority(project, {
      session, development: true,
      send: (to, message, except) => this.connection.send(to, message, except),
      onChange: () => folder.schedule(),
    })
    await authority.start()
    folder.start(authority)
    onSession(session)
  }
  /** Nobody is left. The next participant starts a new session and hosts it. */
  private renew(): void {
    this.credentials = undefined
    this.connection.create()
  }
}
