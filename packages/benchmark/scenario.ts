import { performance, monitorEventLoopDelay } from 'node:perf_hooks'
import { WebSocket } from 'ws'
import * as Y from 'yjs'
import { decodeFrame, encodeFrame } from '@lvce-editor/collaboration-relay/frames'
import { decodeBytes, decodeMessage, encodeBytes, encodeMessage, type Message } from '@lvce-editor/real-time-collaboration/messages'
import { benchmarkFixture } from './fixture.ts'

const count = Number(process.argv[2]), started = performance.now()
const connectBatch = Number(process.env.BENCHMARK_CONNECT_BATCH ?? 20)
if (!Number.isInteger(connectBatch) || connectBatch < 1 || connectBatch > 1000) throw new Error('Invalid connection batch')
const f = await benchmarkFixture(process.env.BENCHMARK_PROCESSES === 'separate')
const delay = monitorEventLoopDelay({ resolution: 20 }); delay.enable()
const cpu = process.cpuUsage()
type Guest = { id: string; doc: Y.Doc; send: (message: Message) => void; onMessage: (message: Message) => void }
const guests: Guest[] = [], sent = new Map<string, number>(), arrived = new Map<string, number[]>(), latency: number[] = []
// The host is a participant as well.
let connected = 1, received = 0, peakRss = 0, unexpectedCloses = 0, receivedBytes = 0, receivedFrames = 0, peakHeap = 0
let finishing = false
// The guests share decoded compressed messages within this process. The bounded
// cache avoids measuring repeated gzip and JSON decoding as server capacity;
// every byte still traverses every real WebSocket. Browsers do not share this
// cache, so this is explicitly not a browser limit.
const decoded = new Map<string, Message | Promise<Message>>()
function decode(payload: Uint8Array): Message | Promise<Message> {
  if (payload[0] === 0) return decodeMessage(payload)
  // A gzip stream ends with its checksum and length.
  const key = `${payload.length}:${Buffer.from(payload.subarray(-8)).toString('hex')}`
  const known = decoded.get(key)
  if (known) return known
  const message = decodeMessage(payload)
  decoded.set(key, message)
  if (decoded.size > 64) decoded.delete(decoded.keys().next().value!)
  return message
}
const progress = () => {
  const memory = process.memoryUsage()
  peakRss = Math.max(peakRss, memory.rss); peakHeap = Math.max(peakHeap, memory.heapUsed)
  return { count, connected, connectBatch, setupMs: Math.round(performance.now() - started), peakRssBytes: peakRss, peakHeapBytes: peakHeap, unexpectedCloses, receivedBytes, receivedFrames, eventLoopP95Ms: delay.percentile(95) / 1e6, eventLoopMaxMs: delay.max / 1e6, cpuMs: (process.cpuUsage(cpu).user + process.cpuUsage(cpu).system) / 1000, ...f.metrics() }
}
const monitor = setInterval(() => process.send?.(progress()), 1000)
function connect(index: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(f.url), doc = new Y.Doc()
    const guest: Guest = {
      id: '', doc, onMessage: () => {},
      // Messages of this size are never compressed.
      send: message => socket.send(encodeFrame({ to: 'owner' }, encodeMessage(message) as Uint8Array)),
    }
    const receive = (message: Message): void => {
      if (message.type === 'snapshot') Y.applyUpdate(doc, decodeBytes(message.update))
      if (message.type === 'roster') { connected++; guests.push(guest); resolve() }
      if (message.type === 'update') {
        Y.applyUpdate(doc, decodeBytes(message.update)); received++
        const at = Date.now(), sentAt = sent.get(message.update)
        if (sentAt !== undefined) latency.push(at - sentAt)
        else if (arrived.has(message.update)) arrived.get(message.update)!.push(at)
        else arrived.set(message.update, [at])
      }
      if (message.type === 'error') reject(new Error(message.message))
      guest.onMessage(message)
    }
    let pending: Promise<void> | undefined
    socket.on('open', () => socket.send(JSON.stringify({ type: 'join', room: f.session })))
    socket.on('error', reject)
    socket.on('close', (code, reason) => { if (!finishing) { unexpectedCloses++; reject(new Error(`Unexpected close ${code}: ${reason}`)) } })
    socket.on('message', (raw, binary) => {
      const bytes = raw as Buffer
      receivedFrames++; receivedBytes += bytes.length
      if (!binary) {
        const message = JSON.parse(bytes.toString())
        if (message.type === 'welcome') { guest.id = message.id; guest.send({ type: 'hello', name: `User ${index}` }) }
        else if (message.type === 'error') reject(new Error(message.message))
        return
      }
      const message = decode(decodeFrame(bytes).payload)
      if (!pending && !(message instanceof Promise)) { receive(message); return }
      const next: Promise<void> = (pending ?? Promise.resolve()).then(async () => receive(await message)).catch(reject)
      pending = next
      void next.then(() => { if (pending === next) pending = undefined })
    })
  })
}
try {
  for (let i = 1; i < count; i += connectBatch) await Promise.all(Array.from({ length: Math.min(connectBatch, count - i) }, (_, j) => connect(i + j)))
  const setupMs = performance.now() - started
  const writers = Math.min(10, count), writing = guests.slice(0, writers - 1)
  // The host grants write access, and each writer learns it before all of them edit at once.
  for (const guest of writing) {
    await new Promise<void>(resolve => {
      guest.onMessage = message => {
        if ((message.type === 'member' && message.member.id === guest.id && message.member.role === 'writer')) { guest.onMessage = () => {}; resolve() }
      }
      f.grant(guest.id)
    })
  }
  const editStarted = performance.now()
  const hostEdit = f.edit('[writer-0]')
  for (const [index, { doc, send }] of writing.entries()) {
    doc.once('update', (update: Uint8Array) => {
      const data = encodeBytes(update)
      sent.set(data, Date.now())
      send({ type: 'update', update: data, sequence: index })
    })
    doc.getText('benchmark.txt').insert(0, `[writer-${index + 1}]`)
  }
  // Its change can arrive before the host has told what it was.
  const { sentAt, update } = await hostEdit
  sent.set(update, sentAt)
  // Every writer reaches everybody else. The host receives the changes of the guests.
  const expectedByGuests = (count - 1) * writers - writing.length, expected = expectedByGuests + writing.length
  while (received < expectedByGuests) await new Promise(resolve => setTimeout(resolve, 10))
  const editMs = performance.now() - editStarted
  for (const at of arrived.get(update) ?? []) latency.push(at - sentAt)
  const { lost, received: receivedByHost, text } = await f.summary()
  const deliveries = received + receivedByHost
  const converged = connected === count && deliveries === expected && unexpectedCloses === 0 && !lost && guests.every(({ doc }) => doc.getText('benchmark.txt').toString() === text) && Array.from({ length: writers }, (_, i) => `[writer-${i}]`).every(marker => text.includes(marker))
  latency.sort((a, b) => a - b)
  process.send?.({ ...progress(), status: converged ? 'passed' : 'failed', reason: converged ? undefined : 'Replica divergence, missing writers or unexpected disconnects', converged, setupMs: Math.round(setupMs), editMs: Math.round(editMs), writers, deliveries, deliveriesPerSecond: Math.round(deliveries / editMs * 1000), p50Ms: Math.round(latency[Math.floor(latency.length * .5)] || 0), p95Ms: Math.round(latency[Math.floor(latency.length * .95)] || 0) })
} catch (error) { process.send?.({ ...progress(), status: 'failed', reason: error instanceof Error ? error.message : String(error) }) }
finally { finishing = true; delay.disable(); clearInterval(monitor); await f.close(); for (const { doc } of guests) doc.destroy(); process.disconnect?.() }
