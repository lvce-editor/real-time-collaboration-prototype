import { resolve } from 'node:path'
import { FolderSession } from '@lvce-editor/real-time-collaboration/folder-session'
import { ProjectFolder } from '@lvce-editor/real-time-collaboration/project-folder'

// Shares one folder through a relay. The development server starts it as a
// process of its own, because reading and writing a project is not its job.
const [url, path] = process.argv.slice(2)
const folder = new ProjectFolder(resolve(path))
let session: FolderSession | undefined
let closing: Promise<void> | undefined
const close = (): void => { closing ??= (session?.close() ?? Promise.resolve()).finally(() => process.exit()) }
// Ctrl+C can deliver the signal twice, from the terminal and from npm.
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, close)
process.on('message', close)
// The server is gone, whatever the reason.
process.on('disconnect', close)

try {
  // Reading it now reports an unusable folder before anybody joins.
  await folder.load()
  console.info(`[collaboration] sharing ${folder.path}`)
  session = new FolderSession({ url, folder, onSession: id => { process.send?.({ session: id }) } })
  if (!closing) session.start()
} catch (error) {
  console.error(`[collaboration] ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
