import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket } from 'ws'
import { decodeFrame, encodeFrame, type Target } from '../src/frames.ts'
import { createRelay, isAllowedOrigin, type RelayOptions } from '../src/relay.ts'

async function start(t: TestContext, options?: RelayOptions) {
  const relay = createRelay(options), server = createServer()
  server.on('upgrade', (request, socket, head) => isAllowedOrigin(request) ? relay.upgrade(request, socket, head) : socket.destroy())
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await relay.close(); server.close() })
  return { relay, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` }
}
async function open(url: string, hello: unknown) {
  const socket = new WebSocket(url), messages: any[] = [], waiting = new Set<() => void>()
  socket.on('error', () => {})
  socket.on('message', (raw: Buffer, binary) => {
    const frame = binary ? decodeFrame(raw) : undefined
    messages.push(frame ? { type: 'data', from: frame.header.from, header: frame.header, payload: Buffer.from(frame.payload).toString() } : JSON.parse(raw.toString()))
    for (const check of waiting) check()
  })
  const closed = new Promise<number>(resolve => socket.once('close', code => resolve(code)))
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  const next = (type: string) => new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No ${type}; received ${JSON.stringify(messages)}`)), 3000)
    const check = () => {
      const index = messages.findIndex(message => message.type === type)
      if (index < 0) return
      clearTimeout(timer); waiting.delete(check); resolve(messages.splice(index, 1)[0])
    }
    waiting.add(check); check()
  })
  socket.send(JSON.stringify(hello))
  return { socket, messages, closed, next, send: (to: Target, payload: string, extra = {}) => socket.send(encodeFrame({ to, ...extra }, Buffer.from(payload))) }
}
async function room(t: TestContext, guests = 2, options?: RelayOptions) {
  const { relay, url } = await start(t, options)
  const owner = await open(url, { type: 'create' }), welcome = await owner.next('welcome')
  const members = []
  for (let i = 0; i < guests; i++) {
    const guest = await open(url, { type: 'join', room: welcome.room })
    members.push({ ...guest, welcome: await guest.next('welcome') }); await owner.next('joined')
  }
  return { relay, url, owner, welcome, members }
}
const settle = async (client: Awaited<ReturnType<typeof open>>) => { client.socket.send('{"type":"ping"}'); await client.next('pong') }

test('payloads are forwarded unread between two or more members with an authenticated sender', async t => {
  const { owner, welcome, members: [a, b] } = await room(t)
  // Neither JSON nor any collaboration message: the relay must not care.
  a.send('owner', '\u0000 not json {', { from: welcome.id })
  const received = await owner.next('data')
  assert.equal(received.payload, '\u0000 not json {')
  assert.deepEqual(received.header, { from: a.welcome.id })
  owner.send('all', 'to everyone')
  for (const guest of [a, b]) assert.deepEqual(await guest.next('data').then(({ from, payload }) => ({ from, payload })), { from: welcome.id, payload: 'to everyone' })
  owner.send('all', 'not to a', { except: a.welcome.id }); assert.equal((await b.next('data')).payload, 'not to a')
  owner.send([b.welcome.id], 'to one'); assert.equal((await b.next('data')).payload, 'to one')
  a.send([b.welcome.id], 'guest to guest'); assert.equal((await b.next('data')).from, a.welcome.id)
  await settle(a); await settle(owner)
  assert.equal([...a.messages, ...owner.messages].some(message => message.type === 'data'), false)
})
test('guests cannot address several members at once', async t => {
  const { members: [a, b] } = await room(t)
  a.send('all', 'flood'); assert.match((await a.next('error')).message, /Invalid target/)
  assert.equal(await a.closed, 1008)
  await settle(b); assert.equal(b.messages.some(message => message.type === 'data'), false)
})
test('rooms are separate and need credentials', async t => {
  const { url, welcome, members: [a] } = await room(t)
  const other = await open(url, { type: 'create' }), otherWelcome = await other.next('welcome')
  a.send([otherWelcome.id], 'across rooms'); await settle(a); await settle(other)
  assert.deepEqual(other.messages, [])
  for (const [hello, reason] of [
    [{ type: 'join', room: 'missing' }, /Session unavailable or expired/],
    [{ type: 'resume', room: otherWelcome.room, id: welcome.id, token: welcome.token }, /Invalid credentials/],
    [{ type: 'resume', room: welcome.room, id: welcome.id, token: a.welcome.token }, /Invalid credentials/],
    [{ type: 'ping' }, /Authenticate first/],
  ] as const) {
    const client = await open(url, hello)
    assert.match((await client.next('error')).message, reason); assert.equal(await client.closed, 1008)
  }
})
test('a resumed connection keeps its identity and replaces the previous one', async t => {
  const { url, owner, welcome, members: [a] } = await room(t, 1)
  const again = await open(url, { type: 'resume', room: welcome.room, id: a.welcome.id, token: a.welcome.token })
  assert.equal((await again.next('welcome')).id, a.welcome.id); assert.equal(await a.closed, 1000)
  await owner.next('joined'); await settle(owner)
  assert.equal(owner.messages.some(message => message.type === 'left'), false)
  again.socket.close(); assert.equal((await owner.next('left')).id, a.welcome.id)
})
test('members learn when the owner leaves and returns, and the owner who is there', async t => {
  const { url, owner, welcome, members: [a, b] } = await room(t)
  owner.socket.close(); assert.equal((await a.next('owner')).online, false)
  b.socket.close(); await b.closed
  a.send('owner', 'nobody listens'); await settle(a)
  const back = await open(url, { type: 'resume', room: welcome.room, id: welcome.id, token: welcome.token })
  assert.deepEqual((await back.next('welcome')).online, [a.welcome.id])
  assert.equal((await a.next('owner')).online, true)
})
test('limits: members, rooms, idle time, frame size and slow consumers', async t => {
  const { relay, url, owner, welcome, members: [a] } = await room(t, 1, { maxMembers: 2, maxRooms: 1, idleMs: 20, maxPayload: 2000 })
  assert.match((await (await open(url, { type: 'join', room: welcome.room })).next('error')).message, /participant limit/)
  assert.match((await (await open(url, { type: 'create' })).next('error')).message, /session limit/)
  // The room stays while somebody is connected, even when nobody sends anything.
  await new Promise(resolve => setTimeout(resolve, 60)); assert.equal(relay.rooms.size, 1)
  Object.defineProperty(relay.rooms.get(welcome.room)!.members.get(a.welcome.id)!.socket!, 'bufferedAmount', { value: 5_000_000 })
  owner.send('all', 'x'); assert.equal(await a.closed, 1013)
  owner.send('all', 'x'.repeat(3000)); assert.equal(await owner.closed, 1009)
  await new Promise(resolve => setTimeout(resolve, 80)); assert.equal(relay.rooms.size, 0)
})
test('pages of other origins cannot connect', async t => {
  const { url } = await start(t)
  const socket = new WebSocket(url, { origin: 'https://evil.test' })
  await assert.rejects(new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) }))
})
test('the relay has no collaboration logic to depend on', async () => {
  const directory = new URL('../src/', import.meta.url)
  for (const file of await readdir(directory)) assert.doesNotMatch(await readFile(new URL(file, directory), 'utf8'), /from '(yjs|@lvce-editor|\.\.\/)/, file)
})
