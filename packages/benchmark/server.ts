import { createServer } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { createRelay } from '@lvce-editor/collaboration-relay'
import { measureProcess } from './metrics.ts'

/** The relay, like the server runs it. It never sees what is in the messages. */
export async function startRelay() {
  const relay = createRelay(), server = createServer(), sockets = new Set<Socket>()
  let written = 0, read = 0
  server.on('upgrade', relay.upgrade)
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => { written += socket.bytesWritten; read += socket.bytesRead; sockets.delete(socket) })
  })
  await new Promise<void>(resolve => server.listen({ port: 0, host: '127.0.0.1' }, resolve))
  const sum = (key: 'bytesWritten' | 'bytesRead'): number => [...sockets].reduce((total, socket) => total + socket[key], 0)
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/collaboration`,
    traffic: () => ({ serverBytesSent: written + sum('bytesWritten'), serverBytesReceived: read + sum('bytesRead'), serverSockets: sockets.size }),
    close: async () => { await relay.close(); await new Promise(resolve => server.close(resolve)) },
  }
}

if (import.meta.main) {
  const relay = await startRelay(), metrics = measureProcess('server')
  const report = (type: string): void => { process.send?.({ type, url: relay.url, metrics: { ...metrics.read(), ...relay.traffic() } }) }
  const monitor = setInterval(() => report('metrics'), 1000)
  process.on('message', () => report('summary'))
  process.on('disconnect', () => { clearInterval(monitor); metrics.stop(); void relay.close().finally(() => process.exit()) })
  report('ready')
}
