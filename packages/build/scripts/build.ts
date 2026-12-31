import { build } from 'esbuild'
import { copyFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildWorkbench } from './workbench-patch.ts'

const source = (file: string): string => fileURLToPath(new URL(`../../collaboration/src/${file}`, import.meta.url))
const output = fileURLToPath(new URL('../../../dist/', import.meta.url))
await mkdir(output, { recursive: true })
const extension = join(output, 'extension')
await build({
  entryPoints: { 'collaboration-page': source('page/main.ts'), 'extension/dist/collaborationMain': source('extension/main.ts') },
  bundle: true, format: 'esm', outdir: output, sourcemap: true, target: 'es2022',
  // The extension API supports Node as well. A browser never runs those parts.
  external: ['electron', 'node:*'],
})
await copyFile(source('page/collaboration.css'), join(output, 'collaboration.css'))
await copyFile(source('extension/extension.json'), join(extension, 'extension.json'))
await buildWorkbench(output, extension)
