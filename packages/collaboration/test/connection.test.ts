import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { decodeFrame, encodeFrame } from '@lvce-editor/collaboration-relay/frames'
import { RelayConnection, type ConnectionEvent } from '../src/connection.ts'
import { decodeMessage, encodeMessage, type Message } from '../src/messages.ts'

// Above the size from which messages are compressed, which takes more than one tick.
const large = { type: 'roster', text: 'x'.repeat(5_000) }
const small = { type: 'update', update: 'small' }

function harness(t: TestContext) {
  const sockets: Socket[] = [], events: ConnectionEvent[] = []
  class Socket {
    static OPEN = 1
    readyState = 1
    bufferedAmount = 0
    sent: (string | Uint8Array)[] = []
    onopen!: () => void; onmessage!: (event: { data: unknown }) => void; onclose!: (event: { reason: string }) => void; onerror!: () => void
    constructor() { sockets.push(this) }
    send(data: string | Uint8Array): void { this.sent.push(data) }
    close(): void { this.readyState = 3 }
    async receive(message: Message): Promise<void> { this.pass(await encodeMessage(message)) }
    pass(payload: Uint8Array): void { this.onmessage({ data: encodeFrame({ from: 'member' }, payload).buffer }) }
  }
  const { WebSocket } = globalThis
  globalThis.WebSocket = Socket as any
  const connection = new RelayConnection('ws://fixture/collaboration', event => events.push(event))
  t.after(() => { connection.close(); globalThis.WebSocket = WebSocket })
  const connect = (): Socket => {
    connection.resume({ session: 's', token: 't', id: 'i' })
    const socket = sockets.at(-1)!
    socket.onopen()
    return socket
  }
  const settled = (): Promise<unknown> => new Promise(resolve => setTimeout(resolve, 100))
  return { connect, connection, events, settled, names: () => events.map(event => event.type === 'message' ? event.message.type : event.type) }
}

test('compressed messages and later small ones keep their order in both directions', async t => {
  const h = harness(t), socket = h.connect()
  h.connection.send('all', large); h.connection.send('owner', small); h.connection.send(['a'], small)
  const [first, second] = [await encodeMessage(large), await encodeMessage(small)]
  socket.pass(first); socket.pass(second)
  assert.deepEqual(h.names(), [])
  await h.settled()
  assert.deepEqual(h.names(), ['roster', 'update'])
  const sent = await Promise.all(socket.sent.slice(1).map(async data => {
    const { header, payload } = decodeFrame(data as Uint8Array)
    return [header.to, (await decodeMessage(payload)).type]
  }))
  assert.deepEqual(sent, [['all', 'roster'], ['owner', 'update'], [['a'], 'update']])
})
test('a closed connection cannot deliver what it was still decoding', async t => {
  const h = harness(t), old = h.connect(), obsolete = await encodeMessage(large)
  old.pass(obsolete); old.onclose({ reason: '' })
  await h.connect().receive({ type: 'snapshot' })
  await h.settled()
  assert.deepEqual(h.names(), ['disconnected', 'snapshot'])
})
test('a replaced connection is reported apart from a lost one', t => {
  const h = harness(t)
  h.connect().onclose({ reason: 'Connection replaced' })
  h.connect().onclose({ reason: 'Slow consumer; reconnect for snapshot' })
  assert.deepEqual(h.names(), ['replaced', 'disconnected'])
})
test('a connection that receives faster than it can decode starts over', async t => {
  const h = harness(t), socket = h.connect(), first = await encodeMessage(large), next = await encodeMessage(small)
  socket.pass(first)
  for (let i = 0; i < 2048; i++) socket.pass(next)
  assert.equal(socket.readyState, 3)
  await h.settled()
  assert.deepEqual(h.names(), ['disconnected'])
})
test('a socket that cannot keep up with sending is given up', t => {
  const h = harness(t), socket = h.connect()
  socket.bufferedAmount = 8_000_000
  h.connection.send('owner', small)
  assert.deepEqual(h.names(), ['disconnected'])
})
test('unreadable data of another member does not end the connection', async t => {
  const h = harness(t), socket = h.connect()
  socket.pass(new Uint8Array([7, 1, 2])); socket.pass(new Uint8Array([1, 1, 2])); socket.pass(new TextEncoder().encode('\0{"no":"type"}'))
  await socket.receive(small)
  await h.settled()
  assert.deepEqual(h.names(), ['update'])
})
