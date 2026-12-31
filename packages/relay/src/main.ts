import { createServer } from 'node:http'
import { createRelay, isAllowedOrigin } from './relay.ts'

// The relay as a process of its own, for a workbench served from elsewhere:
//   PORT=3100 ALLOWED_ORIGINS=https://editor.example node packages/relay/src/main.ts
const relay = createRelay()
const allowed = (process.env.ALLOWED_ORIGINS ?? '').split(',').filter(Boolean)
const server = createServer((_request, response) => { response.statusCode = 404; response.end('Not found') })
server.on('upgrade', (request, socket, head) => {
  if (request.url === '/collaboration' && isAllowedOrigin(request, allowed)) relay.upgrade(request, socket, head)
  else socket.destroy()
})
server.listen(Number(process.env.PORT ?? 3100), process.env.HOST ?? '127.0.0.1', () => console.info('[relay] listening', server.address()))
