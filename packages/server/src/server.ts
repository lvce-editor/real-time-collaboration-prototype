import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectFolder } from '@lvce-editor/real-time-collaboration/project-folder'
import { createCollaboration } from '@lvce-editor/real-time-collaboration/server'
// The pinned LVCE server owns HTTP listening. Local postinstall hooks mount this
// isolated view without exposing LVCE's unauthenticated local filesystem RPC.
declare global {
  var lvceCollaboration: ReturnType<typeof createCollaboration> | undefined
}

const development = process.argv.includes('--dev')

// The development project lives in a folder on disk, so that it survives a
// restart. Reading it now reports an unusable folder before anybody joins.
async function openProjectFolder(): Promise<ProjectFolder> {
  const prefix = '--folder='
  const argument = process.argv.filter(value => value.startsWith(prefix)).at(-1)?.slice(prefix.length)
  const folder = new ProjectFolder(argument ? resolve(argument) : fileURLToPath(new URL('../../../dev-project', import.meta.url)))
  await folder.load()
  console.info(`[collaboration] sharing ${folder.path}`)
  return folder
}

const collaboration = createCollaboration({ development, folder: development ? await openProjectFolder() : undefined })
globalThis.lvceCollaboration = collaboration
if (development) {
  // Ctrl+C can deliver the signal twice, from the terminal and from npm.
  let closing: Promise<void> | undefined
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => { closing ??= collaboration.close().finally(() => process.exit()) })
  }
}
process.env.HOST ||= '127.0.0.1'
await import('@lvce-editor/server/bin/server.js')
