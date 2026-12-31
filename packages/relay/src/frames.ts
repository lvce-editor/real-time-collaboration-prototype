// A data frame is a JSON header followed by a payload that the relay never reads:
//   4 bytes header length (big endian) | header | payload
// Members send { to }, or { to: 'all', except }. The relay replaces it by { from }. The sender of a
// message is therefore always the one the relay authenticated.
export type Target = 'owner' | 'all' | readonly string[]

const encoder = new TextEncoder(), decoder = new TextDecoder()

export function encodeFrame(header: { to: Target; except?: string } | { from: string }, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const head = encoder.encode(JSON.stringify(header))
  const frame = new Uint8Array(4 + head.length + payload.length)
  new DataView(frame.buffer).setUint32(0, head.length)
  frame.set(head, 4)
  frame.set(payload, 4 + head.length)
  return frame
}

export function decodeFrame(frame: Uint8Array): { header: any; payload: Uint8Array } {
  if (frame.length < 4) throw new Error('Invalid frame')
  const length = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0)
  if (length > frame.length - 4) throw new Error('Invalid frame')
  return { header: JSON.parse(decoder.decode(frame.subarray(4, 4 + length))), payload: frame.subarray(4 + length) }
}
