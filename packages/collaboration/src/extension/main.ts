import { activate, registerCommand } from '@lvce-editor/api'
import { connectChannel, type PageMethods, type StartOptions } from '../page-channel.ts'
import { Session } from './session.ts'
import { documentEvent, Workbench } from './workbench.ts'

// The commands are declared in extension.json. Only the controls are shown to the user.
let session: Session | undefined
let ready: Promise<void> = Promise.resolve()
let workbenchStarted = (): void => {}
const started = new Promise<void>(resolve => { workbenchStarted = resolve })

/** The page of this window introduces itself. It waits for no answer, since the workbench may still be starting. */
function connect(options: StartOptions): void {
  if (session) return
  const workbench = new Workbench()
  const methods = {}
  const { remote } = connectChannel<PageMethods>(options.channel, methods)
  const current = session = new Session(workbench, remote, options)
  // For tests, which send messages that the interface never would.
  Object.assign(globalThis, { collaborationSession: current })
  // A folder that is opened while the views of the workbench are loading is not shown.
  ready = Promise.all([started, workbench.observeDocuments()]).then(() => { current.start() })
  const { action } = current.methods
  Object.assign(methods, current.methods, { action: (...args: Parameters<typeof action>) => ready.then(() => action(...args)) })
}

registerCommand({ id: 'collaboration.controls', execute: () => {
  // The menu stays open until the user chooses, so the caller does not wait.
  void ready.then(() => session?.action()).catch(console.error)
} })
registerCommand({ id: 'collaboration.connect', execute: options => connect(options as StartOptions) })
registerCommand({ id: 'collaboration.started', execute: () => workbenchStarted() })
registerCommand({ id: 'collaboration.documents', execute: events => session?.documents((events as unknown[]).map(documentEvent)) })
registerCommand({ id: 'collaboration.preview', execute: (kind, payload) => session?.notifyPreview(kind as string, payload) })
await activate()
