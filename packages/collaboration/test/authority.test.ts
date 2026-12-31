import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { createProject, type SavedSession } from '../src/authority.ts'
import { encodeBytes, type Message } from '../src/messages.ts'
import { fixture, hostProject, participant, replicaOf, until } from './helpers.ts'

const project = { 'main.js': 'abc', 'other.txt': 'other' }
async function setup(t: TestContext, files: Record<string, string> = project) {
  const f = await fixture(t)
  const h = await hostProject(t, f.url, files), hs = await h.wait('snapshot')
  const g = await participant(t, f.url, h.session), gs = await g.wait('snapshot')
  await h.wait('roster'); await g.wait('roster')
  return { ...f, h, g, hs, gs }
}
const isRole = (id: string, role: string) => (message: Message) => message.type === 'member' && message.member.id === id && message.member.role === role
async function grant({ h, g }: Pick<Awaited<ReturnType<typeof setup>>, 'h' | 'g'>) {
  h.send({ type: 'permission', id: g.id, role: 'writer' })
  await g.wait(isRole(g.id, 'writer'))
}
/** Settles when everything the participant sent before has been handled. */
const handled = async (g: Awaited<ReturnType<typeof participant>>) => {
  g.send({ type: 'unknown' })
  await g.wait(message => message.type === 'error' && message.message === 'Unknown message')
}

test('a reader cannot change the document of anybody, whatever they send', async t => {
  const { url, h, g, gs } = await setup(t)
  const other = await participant(t, url, h.session, 'Other'), otherReplica = replicaOf(t, await other.wait('snapshot'))
  assert.equal(gs.self.role, 'reader')
  const update = replicaOf(t, gs).edit('main.js', text => text.insert(1, 'FORGED'))
  g.send({ type: 'update', update, sequence: 1 })
  assert.match((await g.wait('error')).message, /Write access/)
  // A replica that shows the rejected edit starts over.
  assert.equal(replicaOf(t, await g.wait('snapshot')).text('main.js'), 'abc')
  g.send({ type: 'create-file', file: 'index.html' })
  assert.match((await g.wait(message => message.type === 'error')).message, /Write access/)
  g.send({ type: 'permission', id: g.id, role: 'writer' })
  assert.match((await g.wait(message => message.type === 'error')).message, /Host approval/)
  // Straight to another guest, as if it came from the host. The relay adds the real sender.
  g.connection.send([other.id], { type: 'update', update, from: h.id, sender: h.id })
  const forged = await other.wait('update')
  assert.equal(forged.sender, g.id)
  assert.notEqual(forged.sender, h.id, 'participants accept updates from the owner of the room only')
  assert.equal(h.text('main.js'), 'abc')
  assert.deepEqual(h.authority.files, ['main.js', 'other.txt'])
  assert.equal(otherReplica.text('main.js'), 'abc')
})
test('request and approval enable edits; revocation rejects subsequent updates', async t => {
  const session = await setup(t), { h, g, gs } = session
  g.send({ type: 'request-write' })
  await h.wait(message => message.type === 'member' && message.member.requested)
  await grant(session)
  const update = replicaOf(t, gs).edit('main.js', text => text.insert(1, 'X'))
  g.send({ type: 'update', update, sequence: 1 })
  assert.equal((await g.wait('ack')).sequence, 1)
  assert.equal(h.text('main.js'), 'aXbc')
  h.send({ type: 'permission', id: g.id, role: 'reader' })
  await g.wait(isRole(g.id, 'reader'))
  g.send({ type: 'update', update })
  await g.wait('error')
})
test('concurrent same-position inserts converge and retain both contributions', async t => {
  const session = await setup(t), { h, g, hs, gs } = session
  await grant(session)
  const a = replicaOf(t, hs), b = replicaOf(t, gs)
  const first = a.edit('main.js', text => text.insert(1, 'HOST')), second = b.edit('main.js', text => text.insert(1, 'GUEST'))
  h.send({ type: 'update', update: first }); g.send({ type: 'update', update: second })
  a.receive(await h.wait('update')); b.receive(await g.wait('update'))
  assert.equal(a.text('main.js'), b.text('main.js'))
  assert.match(a.text('main.js'), /HOST/)
  assert.match(a.text('main.js'), /GUEST/)
})
test('concurrent delete and insert converge without discarding the insertion', async t => {
  const session = await setup(t), { h, g, hs, gs } = session
  await grant(session)
  const a = replicaOf(t, hs), b = replicaOf(t, gs)
  const deletion = a.edit('main.js', text => text.delete(0, 3)), insertion = b.edit('main.js', text => text.insert(1, 'retained'))
  h.send({ type: 'update', update: deletion }); g.send({ type: 'update', update: insertion })
  a.receive(await h.wait('update')); b.receive(await g.wait('update'))
  assert.equal(a.text('main.js'), 'retained')
  assert.equal(b.text('main.js'), 'retained')
})
test('duplicate updates are idempotent and late joins receive the authoritative project', async t => {
  const { url, h, hs } = await setup(t)
  const update = replicaOf(t, hs).edit('main.js', text => text.insert(1, 'ONCE'))
  h.send({ type: 'update', update }); await h.wait('ack')
  h.send({ type: 'update', update }); await h.wait('ack')
  const late = replicaOf(t, await (await participant(t, url, h.session, 'Late')).wait('snapshot'))
  assert.equal(late.text('main.js'), 'aONCEbc')
  assert.equal(late.text('other.txt'), 'other')
})
test('reconnect preserves identity, role and committed state', async t => {
  const session = await setup(t), { url, h, g } = session
  await grant(session)
  g.connection.close()
  await h.wait(message => message.type === 'member' && message.member.id === g.id && !message.member.online)
  const { self } = await (await participant(t, url, g.credentials)).wait('snapshot')
  assert.deepEqual([self.id, self.role, self.name], [g.id, 'writer', 'Guest'])
})
test('a second connection of a participant does not mark them offline', async t => {
  const { url, h, g } = await setup(t)
  const replacement = await participant(t, url, g.credentials)
  await replacement.wait('snapshot'); await g.events.wait('replaced')
  replacement.send({ type: 'request-write' })
  assert.equal((await h.wait(message => message.type === 'member' && message.member.requested)).member.online, true)
})
test('departure and cursor identity are authoritative', async t => {
  const { h, g } = await setup(t)
  g.send({ type: 'cursor', id: 'spoof', file: 'main.js', cursor: { head: {}, anchor: {} } })
  assert.equal((await h.wait('cursor')).id, g.id)
  g.connection.close()
  await h.wait(message => message.type === 'member' && message.member.id === g.id && !message.member.online)
})
test('late joins receive current cursors, but not those of absent participants', async t => {
  const { url, h, g } = await setup(t)
  g.send({ type: 'cursor', file: 'main.js', cursor: { anchor: {}, head: {} } }); await h.wait('cursor')
  const { cursors } = await (await participant(t, url, h.session, 'Late')).wait('roster')
  assert.deepEqual(cursors.map((cursor: any) => [cursor.id, cursor.file]), [[g.id, 'main.js']])
  g.connection.close(); await h.wait(message => message.type === 'member' && message.member.id === g.id && !message.member.online)
  assert.deepEqual((await (await participant(t, url, h.session, 'Later')).wait('roster')).cursors, [])
})
test('a malformed update cannot corrupt the document', async t => {
  const { h } = await setup(t)
  for (const update of ['broken', 'AQIDBAUG', 7]) {
    h.send({ type: 'update', update })
    await h.wait('error')
    assert.equal(h.text('main.js'), 'abc')
  }
})
test('project limits and traversal paths are rejected', () => {
  assert.throws(() => createProject({ '../secret': 'x' }), /Invalid text/)
  assert.throws(() => createProject({ large: 'x'.repeat(500_000) }), /Project limit/)
  assert.throws(() => createProject({}), /Project limit/)
})
test('import normalizes line endings to the native editor document model', () => {
  const { doc } = createProject({ 'file.txt': 'a\r\nb\rc' })
  assert.equal(doc.getText('file.txt').toString(), 'a\nb\nc')
  doc.destroy()
})
test('many participants joining together receive a complete roster, and later changes stay in order', async t => {
  const { url, h } = await setup(t)
  const guests = await Promise.all(Array.from({ length: 40 }, (_, index) => participant(t, url, h.session, `Guest ${index}`)))
  const members = await Promise.all(guests.map(async guest => {
    await guest.wait('snapshot')
    return new Map<string, any>((await guest.wait('roster')).members.map((member: any) => [member.id, member]))
  }))
  await until(() => guests.every((guest, index) => {
    for (const message of guest.messages.splice(0)) for (const member of message.type === 'members' ? message.members : message.type === 'member' ? [message.member] : []) members[index].set(member.id, member)
    return [...members[index].values()].filter(member => member.online).length === 42
  }), 'everybody knows everybody')
  // An access change overtakes collected joins. A join must never undo it.
  h.send({ type: 'permission', id: guests[0].id, role: 'writer' })
  await guests[0].wait(isRole(guests[0].id, 'writer'))
  const replacement = await participant(t, url, guests[0].credentials)
  assert.equal((await replacement.wait('snapshot')).self.role, 'writer')
  replacement.connection.close()
  await h.wait(message => message.type === 'members' && message.members.some((member: any) => member.id === guests[0].id && !member.online))
})
test('shared previews are host-only, reach late joiners and route input to the host', async t => {
  const session = await setup(t, { 'index.html': '<p>', 'main.js': '' }), { url, h, g, gs } = session
  assert.equal(gs.preview, undefined)
  const preview = { id: 'one', revision: 1, file: 'index.html', css: ['p {}'], dom: [{ type: 4, childCount: 0, 'data-id': 'e1' }] }
  h.send({ type: 'preview', preview })
  assert.deepEqual((await g.wait('preview')).preview, preview)
  assert.deepEqual((await (await participant(t, url, h.session, 'Late')).wait('snapshot')).preview, preview)
  // A click for an earlier preview is dropped, the current one is delivered.
  const event = { id: 'one', method: 'handleClick', args: ['e1', 1, 2] }
  g.send({ type: 'preview-event', event: { ...event, id: 'zero' } }); g.send({ type: 'preview-event', event })
  const received = await h.wait('preview-event')
  assert.deepEqual(received.event, event); assert.equal(received.from, g.id)
  // Readers cannot open a preview on the host; writers can.
  g.send({ type: 'preview-request', file: 'index.html' }); await handled(g)
  await grant(session)
  g.send({ type: 'preview-request', file: 'index.html' }); await h.wait('preview-request')
  assert.equal(h.messages.filter(message => message.type === 'preview-request').length, 0)
  h.send({ type: 'preview-close', id: 'one' }); assert.equal((await g.wait('preview-close')).id, 'one')
  assert.equal(h.authority.preview, undefined)
  g.send({ type: 'preview', preview })
  await g.wait(message => message.type === 'error' && /Only the host/.test(message.message))
})
test('writers add files to the project; edits, cursors and late joins include them', async t => {
  const session = await setup(t), { url, h, g, hs } = session
  h.send({ type: 'create-file', file: 'pages/index.html' })
  assert.equal((await g.wait('file')).file, 'pages/index.html')
  const update = replicaOf(t, hs).edit('pages/index.html', text => text.insert(0, '<h1>'))
  h.send({ type: 'update', update, sequence: 1 }); await h.wait('ack')
  h.send({ type: 'cursor', file: 'pages/index.html', cursor: { anchor: {}, head: {} } })
  assert.equal((await g.wait('cursor')).file, 'pages/index.html')
  // Creating the same file again neither fails nor announces it twice.
  await grant(session)
  g.send({ type: 'create-file', file: 'pages/index.html' }); g.send({ type: 'create-file', file: 'guest.txt' })
  assert.equal((await h.wait('file')).file, 'guest.txt')
  const late = await (await participant(t, url, h.session, 'Late')).wait('snapshot')
  assert.deepEqual(late.files, ['main.js', 'other.txt', 'pages/index.html', 'guest.txt'])
  assert.equal(replicaOf(t, late).text('pages/index.html'), '<h1>')
})
test('invalid new files are rejected', async t => {
  const { h } = await setup(t)
  for (const file of ['../secret', 'a//b', '/a', 'main.js/a', '', 1, undefined]) {
    h.send({ type: 'create-file', file })
    assert.match((await h.wait('error')).message, /Invalid text file/, String(file))
  }
  assert.deepEqual(h.authority.files, ['main.js', 'other.txt'])
})
test('a host who reloads continues the session with everything that was acknowledged', async t => {
  const saved: SavedSession = { files: [], members: [], updates: [] }
  const store = {
    update: async (update: Uint8Array) => { await new Promise(resolve => setTimeout(resolve, 5)); saved.updates.push(update) },
    session: async (session: Omit<SavedSession, 'updates'>) => { Object.assign(saved, structuredClone(session)) },
  }
  const { url } = await fixture(t)
  const h = await hostProject(t, url, project, { store }), replica = replicaOf(t, await h.wait('snapshot'))
  saved.updates.push(Y.encodeStateAsUpdate(h.authority.doc))
  const g = await participant(t, url, h.session); await g.wait('snapshot')
  await grant({ h, g })
  const update = replica.edit('main.js', text => text.insert(1, 'KEPT'))
  h.send({ type: 'update', update, sequence: 1 })
  await g.wait('update')
  assert.ok(saved.updates.some(item => encodeBytes(item) === update), 'stored before anybody else sees it')
  h.connection.close(); h.authority.dispose()
  await g.events.wait(event => event.type === 'owner' && !event.online)

  const returned = await hostProject(t, url, {} as never, { store, saved, credentials: h.credentials }).catch(error => error)
  assert.match(String(returned), /Project limit/, 'a project is never replaced by an empty one')
  const again = await hostProject(t, url, project, { store, saved, credentials: h.credentials })
  assert.equal((await again.wait('snapshot')).self.role, 'host')
  await g.events.wait(event => event.type === 'owner' && event.online)
  g.send({ type: 'hello', requested: true })
  const snapshot = await g.wait('snapshot')
  assert.equal(snapshot.self.role, 'writer')
  assert.equal(replicaOf(t, snapshot).text('main.js'), 'aKEPTbc')
})
test('a request made while the host is away reaches them with the next greeting', async t => {
  const { url, h, g } = await setup(t)
  g.connection.close(); await h.wait(message => message.type === 'member' && !message.member.online)
  const returned = await participant(t, url, g.credentials); await returned.wait('snapshot')
  returned.send({ type: 'hello', requested: true })
  assert.equal((await h.wait(message => message.type === 'member' && message.member.requested)).member.id, g.id)
})
