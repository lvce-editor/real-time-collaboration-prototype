import type { Member } from './messages.ts'

type Envelope = { payload: string; signature: string }
type Dependencies = {
  reset: (self?: string) => void
  peer: (id: string, online: boolean) => void
  send: (data: string) => void
  receive: (message: any) => void
  log: (event: string) => void
}

/**
 * Direct delivery between participants of a development session. The page owns the
 * connections; this side decides who is connected and what is accepted. Peers pass
 * on only changes which the authority has accepted and signed, so a peer cannot
 * gain a role by claiming it, and the relay stays the way to recover.
 */
export class PeerSession {
  private readonly dependencies: Dependencies
  private key: Promise<CryptoKey> | undefined
  private self = ''
  private session = ''
  private generation = 0
  private readonly peers = new Map<string, { queue: Promise<void>; queued: number; lastCursor: number }>()

  constructor(dependencies: Dependencies) { this.dependencies = dependencies }

  reset(snapshot?: { peerKey?: JsonWebKey; self: string; session: string }): void {
    this.generation++
    this.peers.clear()
    this.key = undefined
    this.dependencies.reset(snapshot?.peerKey && snapshot.self)
    if (!snapshot?.peerKey || !globalThis.crypto?.subtle) return
    this.self = snapshot.self
    this.session = snapshot.session
    this.key = crypto.subtle.importKey('jwk', snapshot.peerKey, 'Ed25519', false, ['verify'])
    // Without support for these signatures, everything is still delivered by the relay.
    void this.key.catch(() => this.reset())
  }
  member({ id, online }: Member): void {
    if (!this.key || id === this.self) return
    this.peers.delete(id)
    if (online) this.peers.set(id, { queue: Promise.resolve(), queued: 0, lastCursor: 0 })
    else this.dependencies.log('WebRTC peer disconnected')
    this.dependencies.peer(id, online)
  }
  relay({ payload, signature }: Envelope): void {
    if (!this.key) return
    const data = JSON.stringify({ payload, signature })
    // Large changes reach everybody through the relay only.
    if (data.length <= 60_000) this.dependencies.send(data)
  }
  receive(from: string, data: string): void {
    const peer = this.peers.get(from), { key, generation } = this
    if (!peer || !key || data.length > 60_000 || peer.queued >= 64) return
    peer.queued++
    peer.queue = peer.queue.then(async () => {
      const envelope = JSON.parse(data) as Envelope
      const signature = Uint8Array.from(atob(envelope.signature), character => character.charCodeAt(0))
      if (!await crypto.subtle.verify('Ed25519', await key, signature, new TextEncoder().encode(envelope.payload))) return
      const { message, sender, sequence, session } = JSON.parse(envelope.payload)
      if (generation !== this.generation || this.peers.get(from) !== peer || session !== this.session || sender !== from) return
      if (message.type === 'cursor') {
        if (sequence <= peer.lastCursor) return
        peer.lastCursor = sequence
      } else if (message.type !== 'update') return
      this.dependencies.log(`WebRTC receive ${message.type}`)
      this.dependencies.receive(message)
    }).catch(() => {}).finally(() => { peer.queued-- })
  }
}
