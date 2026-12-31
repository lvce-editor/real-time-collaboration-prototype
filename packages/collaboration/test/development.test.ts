import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Authority, createProject } from '../src/authority.ts'
import type { Message } from '../src/messages.ts'
import { PeerSession } from '../src/peer-session.ts'
import { fixture, hostProject, participant, replicaOf, until } from './helpers.ts'

// Participants of a development session deliver accepted changes to each other
// directly. What they pass on is signed by the authority.
test('peers accept only what the authority has signed for them', async t => {
  const sent = new Map<string, Message[]>([['host', []], ['guest', []]])
  const authority = new Authority(createProject({ 'a.txt': '' }), {
    session: 'session', development: true,
    send: (to, message, except) => { for (const [id, messages] of sent) if (to === 'all' ? id !== except : to.includes(id)) messages.push(message) },
  })
  t.after(() => authority.dispose())
  await authority.start()
  authority.connected(['host', 'guest'])
  for (const id of sent.keys()) authority.receive(id, { type: 'hello', name: 'ignored' })
  const find = async (id: string, type: string): Promise<Message> => {
    await until(() => sent.get(id)!.some(message => message.type === type), `${type} for ${id}`)
    return sent.get(id)!.splice(sent.get(id)!.findIndex(message => message.type === type), 1)[0]
  }
  const snapshot = await find('host', 'snapshot'), replica = replicaOf(t, snapshot)
  assert.equal(snapshot.self.name, 'user-1')
  assert.equal((await find('guest', 'snapshot')).self.name, 'user-2')

  const update = replica.edit('a.txt', text => text.insert(0, 'Signed'))
  authority.receive('host', { type: 'update', update, sequence: 1 })
  const change = await find('host', 'peer-relay')
  authority.receive('host', { type: 'cursor', file: 'a.txt', cursor: { anchor: {}, head: {} } })
  const cursor = await find('host', 'peer-relay')
  // Without permission, there is nothing to pass on.
  authority.receive('guest', { type: 'update', update, sequence: 1 })
  assert.match((await find('guest', 'error')).message, /Write access/)
  assert.equal(sent.get('guest')!.some(message => message.type === 'peer-relay'), false)

  const received: Message[] = []
  const peer = (session: string) => {
    const result = new PeerSession({ reset: () => {}, peer: () => {}, send: () => {}, log: () => {}, receive: message => received.push(message) })
    result.reset({ peerKey: snapshot.peerKey, self: 'guest', session })
    for (const id of ['host', 'third']) result.member({ id, name: id, role: 'host', color: '', online: true, requested: false })
    return result
  }
  const text = ({ payload, signature }: Message): string => JSON.stringify({ payload, signature })
  const settled = () => new Promise(resolve => setTimeout(resolve, 100))
  const own = peer('session')
  own.receive('host', text({ ...change, payload: change.payload.replace('"host"', '"third"') }))
  own.receive('third', text(change)); own.receive('stranger', text(change)); own.receive('host', '{')
  peer('other').receive('host', text(change))
  await settled()
  assert.deepEqual(received, [])
  own.receive('host', text(change)); own.receive('host', text(cursor)); own.receive('host', text(cursor))
  await settled()
  assert.deepEqual(received.map(message => message.type), ['update', 'cursor'])
  assert.equal(received[0].update, update)
})
test('signals reach only the addressed member of the same session', async t => {
  const { url } = await fixture(t)
  const host = await hostProject(t, url, { 'a.txt': '' }), other = await hostProject(t, url, { 'a.txt': '' })
  const first = await participant(t, url, host.session), second = await participant(t, url, host.session)
  first.connection.send([second.id], { type: 'signal', description: { type: 'offer', sdp: 'test' } })
  assert.equal((await second.wait('signal')).sender, first.id)
  first.connection.send([other.id], { type: 'signal', description: { type: 'offer' } })
  // Forwarded in order, so the first one would have arrived before.
  first.connection.send([second.id], { type: 'signal', description: { type: 'answer' } })
  await second.wait('signal')
  assert.equal(other.messages.some(message => message.type === 'signal'), false)
})
