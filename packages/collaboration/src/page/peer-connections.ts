type Peer = { connection: RTCPeerConnection; channel?: RTCDataChannel; queue: Promise<void>; queued: number }
type Dependencies = {
  signal: (to: string, description: RTCSessionDescriptionInit) => void
  receive: (from: string, data: string) => void
  log: (event: string) => void
}

/** Browsers offer RTCPeerConnection only to the page. This carries data without reading it, see peer-session.ts. */
export class PeerConnections {
  private readonly dependencies: Dependencies
  private readonly peers = new Map<string, Peer>()
  private self = ''
  constructor(dependencies: Dependencies) { this.dependencies = dependencies }

  reset(self = ''): void {
    for (const { connection } of this.peers.values()) connection.close()
    this.peers.clear()
    this.self = globalThis.RTCPeerConnection ? self : ''
  }
  peer(id: string, online: boolean): void {
    if (!this.self) return
    this.peers.get(id)?.connection.close()
    this.peers.delete(id)
    if (!online) return
    const connection = new RTCPeerConnection({ iceServers: [] })
    const peer: Peer = { connection, queue: Promise.resolve(), queued: 0 }
    this.peers.set(id, peer)
    connection.ondatachannel = event => this.open(id, peer, event.channel)
    connection.onconnectionstatechange = () => { if (connection.connectionState === 'failed') connection.close() }
    if (this.self < id) {
      this.open(id, peer, connection.createDataChannel('collaboration', { ordered: true }))
      this.enqueue(id, peer, async () => {
        await connection.setLocalDescription(await connection.createOffer())
        await this.describe(id, peer)
      })
    }
  }
  accept(from: string, description: RTCSessionDescriptionInit): void {
    const peer = this.peers.get(from)
    if (!peer) return
    this.enqueue(from, peer, async () => {
      await peer.connection.setRemoteDescription(description)
      if (description.type === 'offer') {
        await peer.connection.setLocalDescription(await peer.connection.createAnswer())
        await this.describe(from, peer)
      }
    })
  }
  send(data: string): void {
    for (const { channel } of this.peers.values()) {
      if (channel?.readyState === 'open' && channel.bufferedAmount < 1_000_000) {
        try { channel.send(data) } catch { /* The relay has delivered it already. */ }
      }
    }
  }

  private open(id: string, peer: Peer, channel: RTCDataChannel): void {
    peer.channel = channel
    channel.onopen = () => this.dependencies.log('WebRTC peer connected')
    channel.onmessage = ({ data }) => { if (typeof data === 'string' && data.length <= 60_000 && this.peers.get(id) === peer) this.dependencies.receive(id, data) }
  }
  private enqueue(id: string, peer: Peer, action: () => Promise<void>): void {
    if (peer.queued >= 64) { peer.connection.close(); return }
    peer.queued++
    peer.queue = peer.queue.then(async () => {
      if (this.peers.get(id) === peer) await action()
    }).catch(error => {
      peer.connection.close()
      this.dependencies.log(`WebRTC unavailable; using server transport (${error instanceof Error ? error.name : 'Unknown error'})`)
    }).finally(() => { peer.queued-- })
  }
  private async describe(id: string, peer: Peer): Promise<void> {
    const { connection } = peer
    // One description with all local candidates avoids races between separate ones.
    if (connection.iceGatheringState !== 'complete') await new Promise<void>((resolve, reject) => {
      const finish = (): void => {
        clearTimeout(timer)
        connection.removeEventListener('icegatheringstatechange', check)
        connection.removeEventListener('connectionstatechange', check)
      }
      const check = (): void => {
        if (connection.connectionState === 'closed') { finish(); reject(new Error('Closed')) }
        else if (connection.iceGatheringState === 'complete') { finish(); resolve() }
      }
      const timer = setTimeout(() => { finish(); reject(new Error('ICE timeout')) }, 10_000)
      connection.addEventListener('icegatheringstatechange', check)
      connection.addEventListener('connectionstatechange', check)
      check()
    })
    const description = connection.localDescription?.toJSON()
    if (this.peers.get(id) === peer && description) this.dependencies.signal(id, description)
  }
}
