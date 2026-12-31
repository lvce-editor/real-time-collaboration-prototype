import * as Y from 'yjs'
import { Authority, createProject } from '@lvce-editor/real-time-collaboration/authority'
import { RelayConnection } from '@lvce-editor/real-time-collaboration/connection'
import { encodeBytes } from '@lvce-editor/real-time-collaboration/messages'
import { measureProcess } from './metrics.ts'

const file = 'benchmark.txt'
export type HostSummary = { text: string; received: number; lost: boolean }

/** The participant who hosts. The same authority runs in the extension worker of a browser. */
export async function startHost(url: string) {
  let authority: Authority | undefined, commits = 0, own = 0, lost = false
  let resolve!: (room: { session: string; id: string }) => void, reject!: (error: Error) => void
  const entered = new Promise<{ session: string; id: string }>((res, rej) => { resolve = res; reject = rej })
  const connection = new RelayConnection(url, event => {
    switch (event.type) {
      case 'welcome': {
        const { id, session } = event.welcome
        authority = new Authority(createProject({ [file]: '' }), {
          session, host: id, onChange: () => { commits++ },
          send: (to, message, except) => {
            const others = to === 'all' ? to : to.filter(member => member !== id)
            if (others.length) connection.send(others, message, except === id ? undefined : except)
          },
        })
        authority.connected([])
        authority.receive(id, { type: 'hello', name: 'Host' })
        resolve({ session, id })
        break
      }
      case 'joined': authority?.joined(event.id); break
      case 'left': authority?.left(event.id); break
      case 'message': authority?.receive(event.from, event.message); break
      case 'error': reject(new Error(event.message)); break
      case 'disconnected': lost = true; reject(new Error('The host lost its connection'))
    }
  })
  connection.create()
  const { id, session } = await entered
  return {
    session,
    grant: (writer: string) => authority!.receive(id, { type: 'permission', id: writer, role: 'writer' }),
    /** Returns the change, so that its arrival can be recognized. */
    edit: (text: string): string => {
      const replica = new Y.Doc()
      replica.getText(file).insert(0, text)
      const update = encodeBytes(Y.encodeStateAsUpdate(replica))
      replica.destroy(); own++
      authority!.receive(id, { type: 'update', update, sequence: 0 })
      return update
    },
    summary: (): HostSummary => ({ text: authority!.doc.getText(file).toString(), received: commits - own, lost }),
    close: () => { connection.close(); authority?.dispose() },
  }
}

if (import.meta.main) {
  const host = await startHost(process.argv[2]), metrics = measureProcess('host')
  const report = (type: string, more = {}): void => { process.send?.({ type, ...more, metrics: metrics.read() }) }
  const monitor = setInterval(() => report('metrics'), 1000)
  process.on('message', (message: { type: 'grant' | 'edit' | 'summary'; id: string; text: string }) => {
    if (message.type === 'grant') host.grant(message.id)
    else if (message.type === 'edit') { const sentAt = Date.now(); report('edited', { update: host.edit(message.text), sentAt }) }
    else report('summary', { summary: host.summary() })
  })
  process.on('disconnect', () => { clearInterval(monitor); metrics.stop(); host.close(); process.exit() })
  report('ready', { session: host.session })
}
