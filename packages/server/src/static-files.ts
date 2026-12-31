import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const directory = fileURLToPath(new URL('../../../dist/', import.meta.url))
const page = new Set(['/collaboration-page.js', '/collaboration-page.js.map', '/collaboration.css'])
const mimeTypes: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.map': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.ico': 'image/x-icon' }

// A missing path or a directory is an ordinary 404. Other read failures still fail the request.
const readAsset = async (file: string): Promise<Buffer | undefined> => {
  try {
    return await readFile(file)
  } catch (error) {
    if (error instanceof Error && ['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
    throw error
  }
}

/** Serves the built workbench, and nothing else of this machine. */
export async function serveFile(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const path = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname)
  const isWorkbench = path === '/' || path === '/index.html' || path === '/favicon.ico' || path.startsWith('/6803dac/')
  const base = page.has(path) ? directory : resolve(directory, 'workbench') + sep
  const file = resolve(base, path === '/' ? 'index.html' : `.${path}`)
  const content = request.method === 'GET' && (isWorkbench || page.has(path)) && file.startsWith(base) ? await readAsset(file) : undefined
  if (!content) {
    response.statusCode = 404
    response.setHeader('Content-Type', 'text/plain; charset=utf-8')
    response.end('Not found')
    return
  }
  response.setHeader('Content-Type', mimeTypes[extname(file)] ?? 'application/octet-stream')
  response.end(content)
}
export function setSecurityHeaders(response: ServerResponse): void {
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
}
