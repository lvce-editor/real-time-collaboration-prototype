import { isPreviewEventMethod, isPreviewFile, maxPreviewLength, parsePreviewState, sanitizePreviewDom, type PreviewContent, type PreviewEvent, type PreviewState } from './preview-protocol.ts'

type Dependencies = {
  invoke: (method: string, ...args: any[]) => Promise<any>
  send: (message: Record<string, unknown> & { type: string }) => void
  log: (level: string, event: string, detail?: unknown) => void
  // Keeps the file of the host's preview across a page reload.
  remember: (file: string) => void
  recall: () => string
}
type Mode = '' | 'host' | 'guest'

const minInterval = 50
const createId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')

// Coordinates the native preview with the session. The host's preview worker is
// the only one executing the page; guests mirror its last published state.
export class PreviewSession {
  mode: Mode = ''
  files: string[] = []
  published: PreviewState | undefined
  mirror: PreviewState | undefined
  private readonly dependencies: Dependencies
  private source = ''
  private revision = 0
  private content = ''
  private queued: PreviewContent | undefined
  private publishTimer: ReturnType<typeof setTimeout> | undefined
  private nextPublish = 0
  private openedId = ''
  private changed = new Map<string, string>()
  private refreshing = false
  private tail: Promise<void> = Promise.resolve()

  constructor(dependencies: Dependencies) {
    this.dependencies = dependencies
  }

  // Preview operations may wait for workbench layout. They have their own
  // queue so that text collaboration never waits for them.
  private enqueue(operation: () => Promise<void>): Promise<void> {
    this.tail = this.tail.then(operation).catch(error => {
      console.error(error)
      this.dependencies.log('info', 'Preview error', String(error))
    })
    return this.tail
  }

  // `opening` is the editor being opened for this session. Showing the preview
  // resizes the workbench, which can leave an editor blank while it is created.
  start(role: string, files: string[], preview?: PreviewState, opening?: Promise<unknown>): Promise<void> {
    this.files = files
    const mode: Mode = !files.some(isPreviewFile) ? '' : role === 'host' ? 'host' : 'guest'
    const previousMode = this.mode
    this.mode = mode
    return this.enqueue(async () => {
      if (mode !== previousMode) await this.dependencies.invoke('Collaboration.previewSetMode', mode)
      if (!mode) return
      await opening?.catch(() => {})
      if (mode === 'host') {
        const file = this.published ? '' : this.dependencies.recall()
        if (files.includes(file)) await this.dependencies.invoke('Collaboration.previewOpen', file)
        return
      }
      if (preview) await this.show(preview)
      else await this.hide()
    })
  }

  // The first HTML file of a project turns the preview on.
  fileAdded(role: string, files: string[], file: string): void {
    this.files = files
    if (!this.mode && isPreviewFile(file)) void this.start(role, files)
  }

  // The authority forgets the preview when the host disconnects.
  republish(): void {
    if (this.mode !== 'host' || !this.published) return
    this.dependencies.send({ type: 'preview', preview: this.published })
  }

  async leave(): Promise<void> {
    if (!this.mode) return
    this.mode = ''
    this.stopPublishing()
    this.dependencies.remember('')
    this.changed.clear()
    await this.enqueue(async () => {
      this.mirror = undefined
      this.openedId = ''
      await this.dependencies.invoke('Collaboration.previewClose')
      await this.dependencies.invoke('Collaboration.previewSetMode', '')
    })
  }

  dispose(): void {
    clearTimeout(this.publishTimer)
  }

  // Notifications of the local preview worker.
  notify(kind: string, payload: any): void {
    if (kind === 'publish' && this.mode === 'host') this.publish(payload)
    if (kind === 'close' && this.mode === 'host') {
      const id = this.published?.id
      this.stopPublishing()
      this.dependencies.remember('')
      if (id) this.dependencies.send({ type: 'preview-close', id })
    }
    if (kind === 'event' && this.mode === 'guest' && this.mirror && isPreviewEventMethod(payload.method) && payload.args[0]) {
      this.dependencies.send({ type: 'preview-event', event: { id: this.mirror.id, method: payload.method, args: payload.args } })
    }
    if (kind === 'request' && this.mode === 'guest') this.dependencies.send({ type: 'preview-request', file: payload.file })
  }

  receive(message: any): void {
    switch (message.type) {
      case 'preview':
        if (this.mode === 'guest') void this.enqueue(() => this.show(message.preview))
        break
      case 'preview-close':
        if (this.mode === 'guest') void this.enqueue(() => this.hide())
        break
      case 'preview-request':
        if (this.mode === 'host' && this.files.includes(message.file) && isPreviewFile(message.file)) void this.open(message.file)
        break
      case 'preview-event': {
        const event: PreviewEvent = message.event
        if (this.mode !== 'host' || event.id !== this.published?.id) return
        // Not awaited: a page may block in alert(). Worker messages keep their order.
        this.dependencies.invoke('Collaboration.previewEvent', event.method, event.args).catch(error => this.dependencies.log('info', 'Preview event failed', String(error)))
      }
    }
  }

  open(file: string): Promise<void> {
    return this.enqueue(async () => { await this.dependencies.invoke('Collaboration.previewOpen', file) })
  }

  fileChanged(file: string, text: string): void {
    if (this.mode !== 'host') return
    this.changed.set(file, text)
    if (!this.refreshing) void this.refresh()
  }

  // Edits made while the page is loading are combined into the next refresh.
  private async refresh(): Promise<void> {
    this.refreshing = true
    try {
      while (this.changed.size) {
        const files = Object.fromEntries(this.changed)
        this.changed.clear()
        try { await this.dependencies.invoke('Collaboration.previewFilesChanged', files) }
        catch (error) { this.dependencies.log('info', 'Preview refresh failed', String(error)) }
      }
    } finally { this.refreshing = false }
  }

  private publish({ uid, file, css, dom }: PreviewContent & { uid: number }): void {
    const source = `${uid}:${file}`
    if (source !== this.source) {
      this.stopPublishing()
      this.source = source
      this.dependencies.remember(file)
    }
    this.queued = { file, css, dom }
    if (this.publishTimer !== undefined) return
    this.publishTimer = setTimeout(() => this.flush(), Math.max(0, this.nextPublish - Date.now()))
  }

  private flush(): void {
    this.publishTimer = undefined
    const queued = this.queued
    this.queued = undefined
    if (!queued) return
    const content = JSON.stringify(queued)
    if (content === this.content) return
    if (content.length > maxPreviewLength) {
      this.dependencies.log('info', 'Preview is too large to share', { bytes: content.length })
      return
    }
    this.content = content
    // Bounds animated or large pages to roughly one megabyte per second.
    this.nextPublish = Date.now() + Math.max(minInterval, content.length / 1000)
    this.published = { id: this.published?.id ?? createId(), revision: ++this.revision, ...queued }
    this.dependencies.send({ type: 'preview', preview: this.published })
  }

  private stopPublishing(): void {
    clearTimeout(this.publishTimer)
    this.publishTimer = undefined
    this.queued = undefined
    this.published = undefined
    this.source = ''
    this.content = ''
  }

  private async show(value: PreviewState): Promise<void> {
    if (this.mode !== 'guest') return
    const preview = parsePreviewState(value, this.files)
    if (this.mirror?.id === preview.id && preview.revision <= this.mirror.revision) return
    this.mirror = { ...preview, dom: sanitizePreviewDom(preview.dom) }
    await this.dependencies.invoke('Collaboration.previewMirror', this.mirror)
    // A guest who closed this preview does not get it reopened by later updates.
    if (this.openedId === preview.id) return
    this.openedId = preview.id
    this.dependencies.log('info', 'Host shared a preview', { file: preview.file })
    await this.dependencies.invoke('Collaboration.previewOpen', preview.file, true)
  }

  private async hide(): Promise<void> {
    if (!this.mirror) return
    this.mirror = undefined
    const closed = await this.dependencies.invoke('Collaboration.previewClose')
    await this.dependencies.invoke('Collaboration.previewMirror', undefined)
    if (closed) this.openedId = ''
  }
}
