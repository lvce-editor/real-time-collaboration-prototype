import { fork } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { createRelay, isAllowedOrigin } from '@lvce-editor/collaboration-relay'
import { serveFile, setSecurityHeaders } from './static-files.ts'

// Serves the static workbench with the collaboration extension, and the relay on
// the same port. It contains no collaboration logic: the host's window owns the
// project, and in development a separate process does.
const development = process.argv.includes('--dev')
const prefix = '--folder='
const folder = process.argv.filter(value => value.startsWith(prefix)).at(-1)?.slice(prefix.length) || fileURLToPath(new URL('../../../dev-project', import.meta.url))

let session: string | undefined
const relay = createRelay()
const server = createServer((request, response) => {
  setSecurityHeaders(response)
  if (request.url === '/api/config') {
    // In development, everybody joins the same session. It may still be starting.
    if (development && !session) response.statusCode = 503
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ development, session }))
    return
  }
  serveFile(request, response).catch(() => {
    response.statusCode = 400
    response.end('Bad request')
  })
})
server.on('upgrade', (request, socket, head) => {
  if (request.url === '/collaboration' && isAllowedOrigin(request)) relay.upgrade(request, socket, head)
  else socket.destroy()
})

function startFolderProcess(): void {
  const { port } = server.address() as AddressInfo
  const child = fork(fileURLToPath(new URL('folder-process.ts', import.meta.url)), [`ws://127.0.0.1:${port}/collaboration`, folder], { execArgv: ['--no-experimental-webstorage'] })
  child.on('message', (message: { session: string }) => {
    if (!session) console.info(`[server] listening on http://127.0.0.1:${port}`)
    session = message.session
  })
  // Without the project there is nothing to develop with.
  child.on('exit', code => process.exit(code ?? 1))
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { if (child.connected) child.send('close') })
}

const host = process.env.HOST || '127.0.0.1'
server.on('error', error => { console.error(`[server] ${error.message}`); process.exit(1) })
server.listen(Number(process.env.PORT || 3000), host, () => {
  if (development) startFolderProcess()
  else console.info(`[server] listening on http://${host}:${(server.address() as AddressInfo).port}`)
})
