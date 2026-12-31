import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import * as Y from 'yjs'
import { createRelay, type RelayOptions } from '@lvce-editor/collaboration-relay'
import { Authority, createProject, type AuthorityStore, type SavedSession } from '../src/authority.ts'
import { RelayConnection, type ConnectionEvent, type Credentials } from '../src/connection.ts'
import { decodeBytes, encodeBytes, type Message } from '../src/messages.ts'

/** A relay that listens on a local port. Everything else in these tests connects to it. */
export async function fixture(t: TestContext, options: RelayOptions = {}) {
  const relay = createRelay(options), server = createServer()
  server.on('upgrade', relay.upgrade)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  t.after(async () => { await relay.close(); await new Promise(resolve => server.close(resolve)) })
  return { relay, url: `ws://127.0.0.1:${port}/collaboration` }
}

/** Collects items, and lets a test wait for and take one of them. */
class Inbox<T extends { type: string }> {
  readonly items: T[] = []
  private readonly waiters = new Set<() => void>()
  readonly push = (item: T): void => {
    this.items.push(item)
    for (const waiter of this.waiters) waiter()
  }
  readonly wait = (match: string | ((item: T) => boolean), timeout = 2500): Promise<T> => new Promise((resolve, reject) => {
    const matches = typeof match === 'string' ? (item: T) => item.type === match : match
    const timer = setTimeout(() => { this.waiters.delete(check); reject(new Error(`Timeout for ${match}; received ${this.items.map(item => item.type)}`)) }, timeout)
    const check = (): void => {
      const index = this.items.findIndex(matches)
      if (index < 0) return
      clearTimeout(timer); this.waiters.delete(check); resolve(this.items.splice(index, 1)[0])
    }
    this.waiters.add(check); check()
  })
}

/** A participant without an editor. `send` skips every check an interface would do. */
export async function participant(t: TestContext, url: string, target: string | Credentials, name = 'Guest') {
  const events = new Inbox<ConnectionEvent>(), inbox = new Inbox<Message>()
  const connection = new RelayConnection(url, event => { if (event.type === 'message') inbox.push({ ...event.message, sender: event.from }); else events.push(event) })
  t.after(() => connection.close())
  if (typeof target === 'string') connection.join(target); else connection.resume(target)
  const event = await events.wait(event => event.type === 'welcome' || event.type === 'error')
  if (event.type !== 'welcome') throw new Error((event as any).message)
  const { id, session, token } = event.welcome
  const send = (message: Message): void => connection.send('owner', message)
  if (event.welcome.ownerOnline) send({ type: 'hello', name })
  return { credentials: { id, session, token }, id, send, wait: inbox.wait, messages: inbox.items, events, connection }
}

/** The host of an invitation session: their window runs the authority and takes part itself. */
export async function hostProject(t: TestContext, url: string, files: Record<string, string>, { store, saved, credentials }: { store?: AuthorityStore; saved?: SavedSession; credentials?: Credentials } = {}) {
  const events = new Inbox<ConnectionEvent>(), inbox = new Inbox<Message>()
  let authority: Authority | undefined
  const connection = new RelayConnection(url, event => {
    if (event.type === 'message') authority?.receive(event.from, event.message)
    else if (event.type === 'joined') authority?.joined(event.id)
    else if (event.type === 'left') authority?.left(event.id)
    else events.push(event)
  })
  t.after(() => { connection.close(); authority?.dispose() })
  if (credentials) connection.resume(credentials); else connection.create()
  const event = await events.wait('welcome') as Extract<ConnectionEvent, { type: 'welcome' }>
  const { id, online, session, token } = event.welcome
  let project: ConstructorParameters<typeof Authority>[0] = createProject(files)
  if (saved) {
    const doc = new Y.Doc()
    for (const update of saved.updates) Y.applyUpdate(doc, update)
    project = { doc, files: saved.files, members: saved.members }
  }
  const current = authority = new Authority(project, {
    session, host: id, store,
    send: (to, message, except) => {
      if (to === 'all' ? except !== id : to.includes(id)) inbox.push(structuredClone(message))
      const others = to === 'all' ? to : to.filter(member => member !== id)
      if (others.length) connection.send(others, message, except === id ? undefined : except)
    },
  })
  current.connected(online ?? [])
  const send = (message: Message): void => current.receive(id, message)
  send({ type: 'hello', name: 'Host' })
  return { credentials: { id, session, token }, id, session, send, wait: inbox.wait, messages: inbox.items, events, connection, authority: current, text: (file: string) => current.doc.getText(file).toString() }
}

/** A replica of a snapshot, with the update of each local change. */
export function replicaOf(t: TestContext, snapshot: Message) {
  const doc = new Y.Doc(), updates: string[] = []
  t.after(() => doc.destroy())
  Y.applyUpdate(doc, decodeBytes(snapshot.update))
  doc.on('update', (update, origin) => { if (origin !== 'remote') updates.push(encodeBytes(update)) })
  return {
    doc,
    text: (file: string) => doc.getText(file).toString(),
    receive: (message: Message) => Y.applyUpdate(doc, decodeBytes(message.update), 'remote'),
    edit: (file: string, change: (text: Y.Text) => void): string => { change(doc.getText(file)); return updates.at(-1)! },
  }
}
export const until = async (check: () => unknown, message: string, state: () => unknown = () => ''): Promise<void> => {
  const deadline = Date.now() + 10_000
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`Timeout: ${message} ${JSON.stringify(await state())}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}
