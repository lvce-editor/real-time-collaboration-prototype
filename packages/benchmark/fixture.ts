import { fork } from 'node:child_process'
import type { HostSummary } from './host.ts'

export type Fixture = {
  url: string
  session: string
  metrics: () => Record<string, number>
  grant: (id: string) => void
  edit: (text: string) => Promise<{ update: string; sentAt: number }>
  summary: () => Promise<HostSummary>
  close: () => Promise<void>
}
type Reply = { type: string; metrics: Record<string, number>; url: string; session: string; update: string; sentAt: number; summary: HostSummary }

function startProcess(file: string, args: string[] = []) {
  const child = fork(new URL(file, import.meta.url), args, { execArgv: ['--max-old-space-size=768'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  let metrics: Record<string, number> = {}
  child.on('message', (reply: Reply) => { metrics = reply.metrics })
  const wait = (type: string): Promise<Reply> => new Promise((resolve, reject) => {
    const cleanup = (): void => { child.off('message', message); child.off('exit', exited); child.off('error', failed) }
    const message = (reply: Reply): void => { if (reply.type === type) { cleanup(); resolve(reply) } }
    const exited = (code: number | null): void => { cleanup(); reject(new Error(`${file} exited ${code}`)) }
    const failed = (error: Error): void => { cleanup(); reject(error) }
    child.on('message', message); child.once('exit', exited); child.once('error', failed)
  })
  return {
    metrics: () => metrics, wait,
    send: (message: Record<string, unknown>) => { child.send(message) },
    request: (message: Record<string, unknown>, type: string) => { const reply = wait(type); child.send(message); return reply },
    close: async () => {
      if (child.exitCode !== null || child.signalCode) return
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
      if (child.connected) child.disconnect()
      await exited
    },
  }
}

/** Relay, host and guests in one process, or each of them in its own. */
export async function benchmarkFixture(separate: boolean): Promise<Fixture> {
  if (!separate) {
    // Loaded only here: with separate processes, this one contains neither of them.
    const [{ startRelay }, { startHost }] = await Promise.all([import('./server.ts'), import('./host.ts')])
    const relay = await startRelay(), host = await startHost(relay.url)
    return {
      url: relay.url, session: host.session, metrics: () => ({}), grant: host.grant,
      edit: async text => { const sentAt = Date.now(); return { update: host.edit(text), sentAt } },
      summary: async () => host.summary(),
      close: async () => { host.close(); await relay.close() },
    }
  }
  const relay = startProcess('./server.ts')
  const { url } = await relay.wait('ready')
  const host = startProcess('./host.ts', [url])
  const { session } = await host.wait('ready')
  return {
    url, session, metrics: () => ({ ...relay.metrics(), ...host.metrics() }),
    grant: id => host.send({ type: 'grant', id }),
    edit: text => host.request({ type: 'edit', text }, 'edited'),
    summary: async () => { const [{ summary }] = await Promise.all([host.request({ type: 'summary' }, 'summary'), relay.request({}, 'summary')]); return summary },
    close: async () => { await host.close(); await relay.close() },
  }
}
