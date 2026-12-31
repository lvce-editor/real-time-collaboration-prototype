import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import { port } from '../ports.ts'

// Real TCP faults between one browser and the server. Unlike page-level request
// interception these reach the WebSocket owned by the extension worker.
export async function faultyNetwork(target = port) {
  const links = new Set<{ client: Socket; server: Socket }>()
  let available = true
  const stalled = { up: false, down: false }
  const listener = createServer(client => {
    if (!available) { client.destroy(); return }
    const server = connect(target, '127.0.0.1')
    const link = { client, server }
    links.add(link)
    const end = () => { links.delete(link); client.destroy(); server.destroy() }
    for (const socket of [client, server]) socket.on('error', end).on('close', end)
    // A stalled direction swallows bytes, so that connection never recovers.
    // Workbench assets keep loading: only the collaboration socket stalls.
    let collaboration = false
    client.on('data', data => {
      collaboration ||= data.toString('latin1').startsWith('GET /collaboration ')
      if (!collaboration || !stalled.up) server.write(data)
    })
    server.on('data', data => { if (!collaboration || !stalled.down) client.write(data) })
  })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const drop = () => { for (const { client, server } of links) { client.destroy(); server.destroy() } }
  return {
    url: `http://127.0.0.1:${(listener.address() as AddressInfo).port}`,
    /** Closes every connection; new connections still succeed. */
    drop,
    /** Closes every connection and refuses new ones until `restore`. */
    cut: () => { available = false; drop() },
    /** Keeps collaboration sockets open but silently loses their traffic. */
    stall: (direction: 'up' | 'down' | 'both') => { stalled.up = direction !== 'down'; stalled.down = direction !== 'up' },
    /** New connections work again. Stalled ones stay broken: bytes were lost. */
    restore: () => { if (stalled.up || stalled.down) drop(); stalled.up = stalled.down = false; available = true },
    close: async () => { drop(); listener.close(); await once(listener, 'close') },
  }
}

// A separate collaboration server that tests may stop without affecting others.
export async function startServer(port?: number, args: string[] = []) {
  if (!port) {
    const probe = createServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    port = (probe.address() as AddressInfo).port
    probe.close(); await once(probe, 'close')
  }
  const url = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['--no-experimental-webstorage', fileURLToPath(new URL('../../server/src/server.ts', import.meta.url)), ...args], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' })
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGKILL'); await exited
  }
  const deadline = Date.now() + 10_000
  while (!await fetch(`${url}/api/config`).then(response => response.ok, () => false)) {
    if (child.exitCode !== null || Date.now() > deadline) { await stop(); throw new Error('Collaboration server did not start') }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return { port, url, stop }
}
