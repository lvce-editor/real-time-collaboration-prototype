import type * as Y from 'yjs'

// Everything participants tell each other. The relay carries these messages
// without reading them, see frames.ts of the relay.
export type Role = 'host' | 'writer' | 'reader'
export type Member = { id: string; name: string; role: Role; color: string; online: boolean; requested: boolean }
type RelativePositionJSON = ReturnType<typeof Y.relativePositionToJSON>
export type CursorPosition = { anchor: RelativePositionJSON; head: RelativePositionJSON }
export type Cursor = { type: 'cursor'; id: string; file: string; cursor: CursorPosition; sequence: number }
export type Message = Record<string, any> & { type: string }

const encoder = new TextEncoder(), decoder = new TextDecoder()
const plain = 0, gzip = 1
const compressAbove = 4_000
// A small compressed message must not expand without limit in another browser.
const maxMessageBytes = 16_000_000

async function transform(data: Uint8Array, stream: { readable: ReadableStream; writable: WritableStream }, limit = Infinity): Promise<Uint8Array> {
  const reader = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream as any).getReader() as ReadableStreamDefaultReader<Uint8Array>
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.length
    if (length > limit) { await reader.cancel(); throw new Error('Message too large') }
    chunks.push(value)
  }
  const result = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length }
  return result
}
const withFlag = (flag: number, data: Uint8Array): Uint8Array => {
  const result = new Uint8Array(data.length + 1)
  result[0] = flag; result.set(data, 1)
  return result
}

/** Small messages are encoded at once; large ones, such as a big roster, are compressed first. */
export function encodeMessage(message: Message): Uint8Array | Promise<Uint8Array> {
  const data = encoder.encode(JSON.stringify(message))
  return data.length < compressAbove ? withFlag(plain, data) : transform(data, new CompressionStream('gzip')).then(value => withFlag(gzip, value))
}
export function decodeMessage(payload: Uint8Array): Message | Promise<Message> {
  const parse = (data: Uint8Array): Message => {
    const message = JSON.parse(decoder.decode(data))
    if (!message || typeof message.type !== 'string') throw new Error('Invalid message')
    return message
  }
  if (payload[0] === plain) return parse(payload.subarray(1))
  if (payload[0] !== gzip) throw new Error('Invalid message')
  return transform(payload.subarray(1), new DecompressionStream('gzip'), maxMessageBytes).then(parse)
}

export const encodeBytes = (data: Uint8Array): string => {
  let result = ''
  for (let i = 0; i < data.length; i += 0x8000) result += String.fromCharCode(...data.subarray(i, i + 0x8000))
  return btoa(result)
}
export function decodeBytes(data: unknown): Uint8Array<ArrayBuffer> {
  if (typeof data !== 'string' || data.length > 3_000_000) throw new Error('Invalid update')
  return Uint8Array.from(atob(data), character => character.charCodeAt(0))
}
