import type { Notice, NoticeAction } from './access-view.ts'

/** What the extension can ask of the page: everything that needs a DOM or a browser window. */
export type PageMethods = {
  /** The page shows this state. It decides nothing by itself. */
  update: (state: PageState) => void
  presence: (editors: EditorPresence[]) => void
  /** Repeats the time of a message that is already shown. */
  extendNotice: (notice: Notice) => void
  /** Lets the user choose a folder, and reads its files. */
  readFolder: () => Promise<Record<string, string> | undefined>
  copy: (text: string) => Promise<boolean>
  download: (name: string, text: string) => void
  /** Survives a reload of this window. An empty value removes the entry. */
  remember: (key: string, value: string) => void
  rememberLogLevel: (level: string) => void
  resetPeers: (self?: string) => void
  peer: (id: string, online: boolean) => void
  acceptSignal: (from: string, description: RTCSessionDescriptionInit) => void
  sendToPeers: (data: string) => void
}
/** What the page reports to the extension. */
export type ExtensionMethods = {
  action: (id?: string, args?: Record<string, unknown>) => Promise<void>
  snapshot: () => unknown
  dismissNotice: (key: string) => void
  /** Typed into a read-only editor. The browser does not pass this on to the editor. */
  typed: () => void
  visibleEditors: (uids: number[]) => void
  signal: (to: string, description: RTCSessionDescriptionInit) => void
  peerData: (from: string, data: string) => void
  peerLog: (event: string) => void
}
export type PageState = { connected: boolean; writable: boolean; mirrorsPreview: boolean; notices: Notice[] }
export type PresenceRange = { row: number; start: number; end: number; line: string }
export type RemoteCursor = { id: string; name: string; color: string; row: number; column: number; line: string; selection: PresenceRange[] }
export type EditorView = { deltaX: number; deltaY: number; rowHeight: number; charWidth: number }
export type EditorPresence = { uid: number; view: EditorView; cursors: RemoteCursor[] }
export type StartOptions = {
  channel: string
  origin: string
  relay: string
  /** The invitation of the link that opened this window. */
  invitation: string
  /** A development session every participant joins at once. */
  session?: string
  development: boolean
  credentials?: string
  preview: string
  logLevel: string
}
export type { NoticeAction }

type Methods = Record<string, (...args: any[]) => unknown>
export type Remote<T extends Methods> = { [K in keyof T]: (...args: Parameters<T[K]>) => Promise<Awaited<ReturnType<T[K]>>> }

/** Requests between the page and the extension of one window, whichever side asks. */
export function connectChannel<R extends Methods>(name: string, methods: Methods): { remote: Remote<R>; dispose: () => void } {
  const channel = new BroadcastChannel(name)
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
  let lastId = 0
  const answer = async (id: number, method: string, args: unknown[]): Promise<void> => {
    try {
      const handler = Object.hasOwn(methods, method) ? methods[method] : undefined
      if (!handler) throw new Error(`Unknown method ${method}`)
      const result = await handler(...args)
      channel.postMessage({ answer: id, result })
    } catch (error) {
      channel.postMessage({ answer: id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  channel.onmessage = ({ data }) => {
    if (data.answer === undefined) { void answer(data.id, data.method, data.args); return }
    const request = pending.get(data.answer)
    pending.delete(data.answer)
    if (data.error === undefined) request?.resolve(data.result)
    else request?.reject(new Error(data.error))
  }
  const remote = new Proxy({}, {
    get: (_target, method) => typeof method !== 'string' || method === 'then' ? undefined : (...args: unknown[]) => new Promise((resolve, reject) => {
      const id = ++lastId
      pending.set(id, { resolve, reject })
      channel.postMessage({ id, method, args })
    }),
  }) as Remote<R>
  return { remote, dispose: () => { channel.close(); pending.clear() } }
}
