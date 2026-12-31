import { isTypedText } from '../access-view.ts'
import { connectChannel, type ExtensionMethods, type PageMethods, type PageState, type StartOptions } from '../page-channel.ts'
import { Notices } from './notices.ts'
import { PeerConnections } from './peer-connections.ts'
import { PresenceOverlay } from './presence-overlay.ts'

// What only a page can do for the collaboration extension: draw above the
// editors, show messages, open WebRTC connections and file dialogs, and remember
// something for this window. All decisions are made by the extension.
const runtimeUrl = '/6803dac/packages/renderer-process/dist/rendererProcessMain.js'
const runtime = await import(runtimeUrl)
const configuration: Promise<{ development: boolean; session?: string }> = fetch('/api/config').then(response => response.json())
await runtime.ready
// Commands that arrive earlier find a workbench without its configuration.
await new Promise<void>(resolve => {
  const check = (): boolean => !!document.querySelector('.Main') && (resolve(), true)
  if (check()) return
  const observer = new MutationObserver(() => { if (check()) observer.disconnect() })
  observer.observe(document.body, { childList: true, subtree: true })
})

const credentialsKey = 'collaboration.credentials', previewKey = 'collaboration.preview', logLevelKey = 'collaboration.logLevel'
const channelName = `collaboration-${Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')}`
let state: PageState = { connected: false, writable: false, mirrorsPreview: false, notices: [] }
let lastInput: HTMLElement | undefined

const presence = new PresenceOverlay()
const notices = new Notices({
  run: ({ id, args }) => { if (id === 'Reload') location.reload(); else void extension.action(id, args).catch(console.error) },
  dismiss: key => { void extension.dismissNotice(key) },
  focusEditor: () => (lastInput?.isConnected ? lastInput : document.querySelector<HTMLElement>('.Editor textarea'))?.focus(),
})
const peers = new PeerConnections({
  signal: (to, description) => { void extension.signal(to, description) },
  receive: (from, data) => { void extension.peerData(from, data) },
  log: event => { void extension.peerLog(event) },
})

async function readFolder(): Promise<Record<string, string> | undefined> {
  const input = document.createElement('input')
  input.type = 'file'; input.webkitdirectory = true; input.multiple = true
  const selected = await new Promise<File[]>(resolve => {
    input.onchange = () => resolve(Array.from(input.files ?? []))
    input.oncancel = () => resolve([])
    input.click()
  })
  if (!selected.length) return undefined
  if (selected.length > 100 || selected.reduce((size, file) => size + file.size, 0) > 500_000) throw new Error('Project limit: 100 text files / 500 kB')
  return Object.fromEntries(await Promise.all(selected.map(async file => {
    const text = await file.text()
    if (text.includes('\0')) throw new Error('Only text files are supported')
    return [file.webkitRelativePath.split('/').slice(1).join('/'), text]
  })))
}
function applyAccess(): void {
  for (const input of document.querySelectorAll<HTMLTextAreaElement>('.Editor textarea')) input.readOnly = !state.writable
  document.body.dataset.collaborationConnected = String(state.connected)
  document.body.dataset.collaborationReadonly = String(!state.writable)
}

const methods: PageMethods = {
  update: next => { state = next; applyAccess(); notices.update(state.notices) },
  presence: editors => presence.update(editors),
  extendNotice: notice => notices.extend(notice),
  readFolder,
  copy: async text => {
    try { await navigator.clipboard.writeText(text); return true } catch { return false }
  },
  download: (name, text) => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    const link = document.createElement('a')
    link.href = url; link.download = name; link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  },
  remember: (key, value) => { if (value) sessionStorage.setItem(key, value); else sessionStorage.removeItem(key) },
  rememberLogLevel: level => localStorage.setItem(logLevelKey, level),
  resetPeers: self => peers.reset(self),
  peer: (id, online) => peers.peer(id, online),
  acceptSignal: (from, description) => peers.accept(from, description),
  sendToPeers: data => peers.send(data),
}
const { remote: extension } = connectChannel<ExtensionMethods>(channelName, methods as any)

document.addEventListener('focusin', ({ target }) => { if (target instanceof HTMLElement && target.matches('.Editor textarea')) lastInput = target })
document.addEventListener('keydown', event => {
  if (!(event.target instanceof Element && event.target.matches('.Editor textarea')) || state.writable) return
  if (isTypedText(event)) void extension.typed()
  // Tab cannot indent here. Like in other read-only text, it moves the focus on.
  else if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && notices.focus('access')) { event.preventDefault(); event.stopPropagation() }
}, true)
// A mirrored form has no page to submit to; the default action would reload the workbench.
document.addEventListener('submit', event => { if (state.mirrorsPreview && (event.target as Element).closest('.Preview')) event.preventDefault() }, true)

// Opening, switching and closing tabs creates and removes the elements of editors.
let visible = ''
function reportEditors(): void {
  const uids = Array.from(document.querySelectorAll<HTMLElement>('.Editor[data-uid]'), editor => Number(editor.dataset.uid))
  if (uids.join() === visible) return
  visible = uids.join()
  void extension.visibleEditors(uids)
}
const observer = new MutationObserver(() => {
  applyAccess()
  presence.schedule()
  reportEditors()
})
observer.observe(document.body, { subtree: true, childList: true, characterData: true })
window.addEventListener('beforeunload', () => { observer.disconnect(); presence.dispose(); notices.dispose(); peers.reset() })

const { development, session } = await configuration
const options: StartOptions = {
  channel: channelName, development, session, origin: location.origin,
  relay: `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/collaboration`,
  invitation: location.hash.slice(1),
  credentials: sessionStorage.getItem(credentialsKey) ?? undefined,
  preview: sessionStorage.getItem(previewKey) ?? '',
  logLevel: localStorage.getItem(logLevelKey) ?? 'info',
}
await runtime.executeCommand('ExtensionHost.executeCommand', 'collaboration.connect', options)
// What happened before the extension listened.
visible = ''
reportEditors()
// For automation and debugging. The interface itself does not use it.
Object.assign(globalThis, { lvceCollaboration: { action: extension.action, snapshot: extension.snapshot } })
