import * as Y from 'yjs'
import { PeerTransport } from './peer-transport.ts'
import { isPreviewFile } from './preview-protocol.ts'
import { PreviewSession } from './preview-session.ts'
import { canAddProjectFile, maxProjectFiles, maxProjectLength } from './project-files.ts'
import { accessChange, accessNotice, isEditCommand, isReadCommand, isTypedText, participantItems, requestNotice, requests, sessionActions, sessionNotice, statusItem, type AccessChange, type AccessView, type Member, type Notice, type NoticeAction, type Phase } from './access-view.ts'
import { Notices } from './notices.ts'
import { applyLocalText, localOrigin, offsetAt, positionAt, relativeSelections, resolveSelections } from './native/binding.ts'

// The real workbench owns editors, keyboard input, Explorer and Output. These
// commands are installed by the version-checked build-time workbench patch.
const runtimeUrl = '/6803dac/packages/renderer-process/dist/rendererProcessMain.js'
const runtime = await import(runtimeUrl)
await runtime.ready
await new Promise<void>(resolve => {
  if (document.querySelector('.Main')) { resolve(); return }
  const observer = new MutationObserver(() => {
    if (document.querySelector('.Main')) { observer.disconnect(); resolve() }
  })
  observer.observe(document.body, { childList: true, subtree: true })
})
const invoke = runtime.executeCommand as (method: string, ...args: any[]) => Promise<any>
type Credentials = { session: string; token: string; id: string }
type Editor = { uid: number; uri: string; x: number; y: number; width: number; height: number }
type NativeState = { text: string; selections: number[]; rowHeight: number; charWidth: number; deltaX: number; deltaY: number }
type Cursor = { sequence: number; id: string; file: string; cursor: { anchor: ReturnType<typeof Y.relativePositionToJSON>; head: ReturnType<typeof Y.relativePositionToJSON> } }
const root = 'memfs:///collaboration/'
const worker = new Worker('/transport-worker.js', { type: 'module' })
const decode = (data: string) => Uint8Array.from(atob(data), c => c.charCodeAt(0))
const encode = (data: Uint8Array) => { let s = ''; for (const b of data) s += String.fromCharCode(b); return btoa(s) }
let credentials: Credentials | undefined, doc: Y.Doc | undefined, self: Member | undefined, connected = false, sequence = 0, reconnectTimer: ReturnType<typeof setTimeout> | undefined
let generation = 0
let files: string[] = [], currentFile = '', logLevel = localStorage.getItem('collaboration.logLevel') || 'info'
const members = new Map<string, Member>(), cursors = new Map<string, Cursor>(), pending = new Set<number>()
const lines: string[] = []
let tail = Promise.resolve()
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = tail.then(operation)
  tail = result.then(() => {}, error => { console.error(error); log('info', 'Collaboration error', String(error)) })
  return result
}
function log(level: string, event: string, detail?: unknown) {
  const levels: Record<string, number> = { off: 0, info: 1, debug: 2, trace: 3 }
  if (levels[level] > levels[logLevel]) return
  lines.push(`${new Date().toISOString()} [${level}] ${event}${detail ? ` ${JSON.stringify(detail)}` : ''}`)
  if (lines.length > 300) lines.shift()
  void invoke('Collaboration.log', lines.join('\n')).catch(console.error)
}
// Traces describe messages without copying document or preview contents.
function describe(message: any): unknown {
  if (message.type === 'update' || message.type === 'snapshot') return { bytes: message.update.length, sequence: message.sequence }
  if (message.type === 'preview') return { file: message.preview.file, revision: message.preview.revision }
  if (message.type === 'preview-event') return { method: message.event.method }
  return message
}
function send(message: any) { if (connected) { log('trace', `send ${message.type}`, describe(message)); worker.postMessage({ type: 'send', message }) } }
function connect() {
  clearTimeout(reconnectTimer)
  worker.postMessage({ type: 'connect', url: `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/collaboration`, credentials })
}
const canWrite = () => connected && (self?.role === 'host' || self?.role === 'writer')
// Messages about access. They follow the session state, see access-view.ts.
// Known once the configuration is loaded. The user may host or join before that.
let development = false
let phase: Phase = 'idle', accessShown = false, sessionShown = false, change: AccessChange | undefined, info: Notice | undefined, status = ''
const dismissed = new Set<string>()
const notices = new Notices({
  run: ({ id, args }) => { if (id === 'Reload') location.reload(); else void action(id, args).catch(console.error) },
  dismiss: key => {
    if (key === 'access') accessShown = false
    else if (key === 'session') sessionShown = false
    else if (key === 'info') info = undefined
    else dismissed.add(key.slice('request:'.length))
    refresh()
  },
  focusEditor: () => (lastInput?.isConnected ? lastInput : document.querySelector<HTMLElement>('.Editor textarea'))?.focus(),
})
let lastInput: HTMLElement | undefined
const arrivals = new Set<string>()
function accessView(): AccessView {
  for (const id of arrivals) if (!members.get(id)?.requested) arrivals.delete(id)
  for (const member of members.values()) if (member.requested) arrivals.add(member.id)
  return { phase, development, self, members: [...members.values()], arrivals: [...arrivals] }
}
let statusTail = Promise.resolve()
function refresh() {
  const view = accessView()
  const waiting = new Set(requests(view).map(member => member.id))
  // A person who asks again is shown again.
  if (view.phase === 'online') for (const id of dismissed) if (!waiting.has(id)) dismissed.delete(id)
  const access = accessShown ? accessNotice(view, change) : undefined
  if (!access) accessShown = false
  notices.update([requestNotice(view, dismissed), access, sessionShown ? sessionNotice(view) : undefined, info].filter(notice => !!notice))
  const item = statusItem(view), next = JSON.stringify(item)
  if (next === status) return
  status = next
  statusTail = statusTail.then(() => status === next ? invoke('Collaboration.status', item) : undefined).catch(console.error)
}
function setPhase(next: Phase) {
  if (next === 'online') accessShown = !!change
  else if (next === 'replaced' || next === 'ended') { accessShown = false; sessionShown = true }
  phase = next
  refresh()
}
function inform(text: string, actions: NoticeAction[] = []) {
  info = { key: 'info', text, actions, ...(actions.length ? {} : { timeout: 10_000 }) }
  refresh()
}
// Called for every blocked edit, so holding a key must not repeat the message.
function editBlocked() {
  if (canWrite() || phase === 'idle' || phase === 'connecting') return
  if (phase === 'replaced' || phase === 'ended') sessionShown = true
  else if (accessShown) { const notice = accessNotice(accessView(), change); if (notice) notices.extend(notice) }
  else { accessShown = true; change = undefined }
  refresh()
}
document.addEventListener('focusin', event => { if (event.target instanceof HTMLElement && event.target.matches('.Editor textarea')) lastInput = event.target })
document.addEventListener('keydown', event => {
  if (!(event.target instanceof Element && event.target.matches('.Editor textarea')) || canWrite()) return
  if (isTypedText(event)) editBlocked()
  // Tab cannot indent here. Like in other read-only text, it moves the focus on.
  // Editor commands are queued, so waiting for one would leave the next key in the editor.
  else if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && accessShown && notices.focus('access')) { event.preventDefault(); event.stopPropagation() }
}, true)
const editorFile = (editor: Editor) => editor.uri.slice(root.length)
async function editors(): Promise<Editor[]> { return invoke('Collaboration.editors') }
async function state(editor: Editor): Promise<NativeState> { return invoke('Collaboration.state', editor.uid) }
// Files that exist only in the workbench of this participant have no shared text.
const sharedText = (file: string) => files.includes(file) ? doc?.getText(file) : undefined
const localFiles = new Set<string>()
function keepLocal(file: string, reason: string) {
  if (localFiles.has(file)) return
  localFiles.add(file)
  log('info', 'File is not shared', { file, reason })
  inform(`${file} is not shared. ${reason}. Only you can see it.`)
}
// The Explorer creates files in the local memory filesystem. Writers add them to
// the project as soon as they are opened, before any cursor or edit refers to them.
async function share(editor: Editor) {
  const file = editorFile(editor)
  if (!doc || files.includes(file) || !canWrite()) return
  if (!canAddProjectFile(files, file)) { keepLocal(file, files.length < maxProjectFiles ? 'Unsupported path' : `Project limit: ${maxProjectFiles} text files`); return }
  // The file can be deleted while its editor stays open.
  const content = await invoke('Collaboration.readFile', file).then((value: string) => value.replace(/\r\n?/g, '\n'), () => undefined)
  if (content === undefined || content.includes('\0') || content.length > maxProjectLength) { keepLocal(file, 'Unsupported content'); return }
  // The session can end or pause while the file is read.
  if (!doc || !canWrite()) return
  files = [...files, file]
  localFiles.delete(file)
  send({ type: 'create-file', file })
  const text = doc.getText(file)
  if (content && !text.length) doc.transact(() => text.insert(0, content), localOrigin)
  preview.fileAdded(self!.role, files, file)
  log('info', 'File added to the project', { file })
  const native = await state(editor)
  if (native.text !== text.toString()) await invoke('Collaboration.snapshot', editor, text.toString(), native.selections)
}
async function shareVisible() {
  for (const editor of (await editors()).filter(isVisible)) await share(editor)
}
async function capture() {
  const result: { editor: Editor; positions: Y.RelativePosition[] }[] = []
  for (const editor of await editors()) {
    const text = sharedText(editorFile(editor))
    if (text) result.push({ editor, positions: relativeSelections(text, (await state(editor)).selections) })
  }
  return result
}
async function sync(captured: Awaited<ReturnType<typeof capture>>) {
  if (!doc) return
  for (const file of files) await invoke('Collaboration.writeFile', file, doc.getText(file).toString())
  const live = new Set((await editors()).map(e => e.uid))
  for (const { editor, positions } of captured) {
    const text = doc.getText(editorFile(editor))
    if (live.has(editor.uid)) await invoke('Collaboration.snapshot', editor, text.toString(), resolveSelections(text, positions))
  }
  await presence()
}
function inputPermissions() {
  for (const input of document.querySelectorAll<HTMLTextAreaElement>('.Editor textarea')) input.readOnly = !canWrite()
  document.body.dataset.collaborationConnected = String(connected)
  document.body.dataset.collaborationReadonly = String(!canWrite())
}
function publishCursor(file: string, native: NativeState) {
  const text = sharedText(file)
  if (!text || !connected) return
  send({ type: 'cursor', file, cursor: {
    anchor: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, offsetAt(native.text, native.selections[0], native.selections[1]))),
    head: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, offsetAt(native.text, native.selections[2], native.selections[3]))),
  } })
}
async function publishActiveCursor() {
  const editor = (await editors()).find(editor => editorFile(editor) === currentFile)
  if (editor) publishCursor(currentFile, await state(editor))
}
const preview = new PreviewSession({
  invoke, send, log,
  remember: file => sessionStorage.setItem('collaboration.preview', file),
  recall: () => sessionStorage.getItem('collaboration.preview') ?? '',
})
const overlays = new Map<number, HTMLElement>()
// Editors in background tabs stay alive without being in the document.
const isVisible = (editor: Editor) => !!document.querySelector(`.Editor[data-uid="${editor.uid}"]`)
let shown = ''
// Opening, switching and closing tabs are not editor commands. Follow them, so
// that the current file, its peers and the own cursor match what the user sees.
function followEditors() {
  const uids = Array.from(document.querySelectorAll<HTMLElement>('.Editor[data-uid]'), editor => editor.dataset.uid!)
  if (uids.join() === shown) return
  const previous = shown.split(',')
  shown = uids.join()
  if (!doc) return
  void enqueue(async () => {
    const visible = (await editors()).filter(isVisible)
    const opened = visible.find(editor => !previous.includes(String(editor.uid)))
    if (opened) currentFile = editorFile(opened)
    else if (visible.length && !visible.some(editor => editorFile(editor) === currentFile)) currentFile = editorFile(visible[0])
    for (const editor of visible) await share(editor)
    await publishActiveCursor(); await presence()
  })
}
function textBoundary(row: HTMLElement, column: number): number | undefined {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode() as Text | null
  if (!node && column === 0) return row.getBoundingClientRect().left
  let remaining = column
  while (node) {
    const length = node.data.length
    if (remaining <= length) {
      const offset = remaining
      if (offset === 0) {
        if (!length) return row.getBoundingClientRect().left
        const range = document.createRange(); range.setStart(node, 0); range.setEnd(node, 1)
        return range.getBoundingClientRect().left
      }
      const range = document.createRange(); range.setStart(node, offset - 1); range.setEnd(node, offset)
      return range.getBoundingClientRect().right
    }
    remaining -= length
    node = walker.nextNode() as Text | null
  }
  return undefined
}
function renderedRow(rows: HTMLElement, line: string, top: number): HTMLElement | undefined {
  let closest: HTMLElement | undefined, distance = Infinity
  for (const candidate of rows.querySelectorAll<HTMLElement>('.EditorRow')) {
    if (candidate.textContent !== line) continue
    const candidateDistance = Math.abs(candidate.getBoundingClientRect().top - top)
    if (candidateDistance < distance) { closest = candidate; distance = candidateDistance }
  }
  return closest
}
async function presence() {
  const live = (await editors()).filter(isVisible)
  for (const [uid, overlay] of overlays) {
    if (!live.some(e => e.uid === uid)) { overlay.remove(); overlays.delete(uid) }
  }
  for (const editor of live) {
    const file = editorFile(editor), text = sharedText(file)
    if (!text) continue
    const native = await state(editor)
    let overlay = overlays.get(editor.uid)
    if (!overlay) { overlay = document.createElement('div'); overlay.className = 'collaboration-presence'; document.body.append(overlay); overlays.set(editor.uid, overlay) }
    Object.assign(overlay.style, { left: `${editor.x}px`, top: `${editor.y}px`, width: `${editor.width}px`, height: `${editor.height}px` })
    overlay.replaceChildren()
    for (const [id, cursor] of cursors) {
      const member = members.get(id)
      if (cursor.file !== file || !member?.online) continue
      const head = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(cursor.cursor.head), doc!)
      const anchor = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(cursor.cursor.anchor), doc!)
      if (!head || head.type !== text) continue
      const [row, col] = positionAt(native.text, head.index)
      const caret = document.createElement('div'); caret.className = 'remote-cursor'; caret.dataset.participant = id
      // LVCE's native content starts after the line-number gutter.
      const element = document.querySelector(`[data-uid="${editor.uid}"]`) ?? document.querySelector('.Editor')
      const rows = element?.querySelector('.EditorRows') as HTMLElement | null
      const gutter = rows ? rows.getBoundingClientRect().left - editor.x : 50
      const lines = native.text.split('\n')
      const rendered = rows && renderedRow(rows, lines[row] ?? '', editor.y + row * native.rowHeight - native.deltaY)
      const measuredX = rendered && textBoundary(rendered, col)
      const caretLeft = measuredX == null ? gutter + col * native.charWidth - native.deltaX : measuredX - editor.x
      const caretTop = rendered ? rendered.getBoundingClientRect().top - editor.y : row * native.rowHeight - native.deltaY
      const caretHeight = rendered?.getBoundingClientRect().height ?? native.rowHeight
      Object.assign(caret.style, { left: `${caretLeft}px`, top: `${caretTop}px`, height: `${caretHeight}px`, borderColor: member.color })
      const label = document.createElement('span'); label.className = 'remote-cursor-label'; label.style.backgroundColor = member.color
      const avatar = document.createElement('span'); avatar.className = 'collaboration-avatar'; avatar.textContent = member.name.slice(0, 1).toUpperCase(); avatar.setAttribute('aria-hidden', 'true')
      label.append(avatar, document.createTextNode(member.name)); caret.append(label); overlay.append(caret)
      if (anchor?.type === text && anchor.index !== head.index) {
        const start = Math.min(anchor.index, head.index), end = Math.max(anchor.index, head.index)
        const [firstRow, firstCol] = positionAt(native.text, start), [lastRow, lastCol] = positionAt(native.text, end)
        const rowsText = native.text.split('\n')
        for (let r = firstRow; r <= lastRow; r++) {
          const a = r === firstRow ? firstCol : 0, b = r === lastRow ? lastCol : rowsText[r].length
          const selection = document.createElement('div'); selection.className = 'remote-selection'
          const selectionRow = rows && renderedRow(rows, rowsText[r], editor.y + r * native.rowHeight - native.deltaY)
          const measuredStart = selectionRow && textBoundary(selectionRow, a)
          const measuredEnd = selectionRow && textBoundary(selectionRow, b)
          const left = measuredStart == null ? gutter + a * native.charWidth - native.deltaX : measuredStart - editor.x
          const width = measuredStart == null || measuredEnd == null ? (b - a) * native.charWidth : measuredEnd - measuredStart
          const top = selectionRow ? selectionRow.getBoundingClientRect().top - editor.y : r * native.rowHeight - native.deltaY
          const height = selectionRow?.getBoundingClientRect().height ?? native.rowHeight
          Object.assign(selection.style, { backgroundColor: member.color, left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` }); overlay.append(selection)
        }
      }
    }
  }
  inputPermissions()
}
const peers = new PeerTransport(message => worker.postMessage({ type: 'send', message }), (message, isCurrent) => handleTransport({ type: 'message', message }, isCurrent), event => log('debug', event))
function handleTransport(data: any, isCurrent = () => true) {
  void enqueue(async () => {
    if (!isCurrent()) return
    if (data.type === 'disconnected') { connected = false; peers.reset(); inputPermissions(); if (credentials) setPhase('offline'); log('info', 'Disconnected; editing paused'); if (credentials) reconnectTimer = setTimeout(connect, 1500); return }
    if (data.type === 'replaced') { connected = false; credentials = undefined; peers.reset(); inputPermissions(); setPhase('replaced'); log('info', 'Session opened in another window; editing paused here'); void preview.leave(); return }
    if (data.type === 'transport-error') { log('info', 'Transport error'); return }
    const message = data.message
    if (!message) return
    if (message.type === 'signal') { peers.accept(message.from, message.description); return }
    if (message.type === 'peer-relay') { peers.relay(message); return }
    log('trace', `receive ${message.type}`, describe(message))
    switch (message.type) {
      case 'snapshot': {
        const epoch = ++generation
        connected = false; inputPermissions()
        doc?.destroy(); doc = new Y.Doc(); Y.applyUpdate(doc, decode(message.update))
        if (pending.size) log('info', 'Reconnected to authority; unacknowledged edits may have been discarded', { count: pending.size })
        // The role can change while this participant is disconnected.
        change = accessChange(self, message.self)
        pending.clear(); cursors.clear(); localFiles.clear(); self = message.self; files = message.files; members.clear()
        for (const member of message.members) members.set(member.id, member)
        for (const cursor of message.cursors) cursors.set(cursor.id, cursor)
        // Signaling can arrive while the workbench opens its native editor.
        // Establish peers before releasing this snapshot's queue position.
        peers.reset(message)
        const project = Object.fromEntries(files.map(file => [file, doc!.getText(file).toString()]))
        await invoke('Collaboration.workspace', project)
        doc.on('update', (update, origin) => { if (origin !== 'remote') { const id = ++sequence; pending.add(id); send({ type: 'update', update: encode(update), sequence: id }) } })
        const current = doc
        current.on('afterTransaction', transaction => {
          for (const file of files) {
            const text = current.getText(file)
            if (transaction.changed.has(text as any)) preview.fileChanged(file, text.toString())
          }
        })
        currentFile = files.includes(currentFile) ? currentFile : files[0]
        // Opening a workbench editor can dispatch focus/input callbacks. Release
        // this queue before waiting on that lifecycle, then reconcile authority.
        const opening = invoke('Collaboration.openFile', root + currentFile)
        void preview.start(message.self.role, files, message.preview, opening)
        void opening.then(() => enqueue(async () => {
          if (epoch !== generation || !credentials) return
          connected = true; setPhase('online')
          await sync(await capture()); await publishActiveCursor(); preview.republish(); log('info', 'Joined collaboration', { role: self?.role, files: files.length })
        })).catch(console.error)
        break
      }
      case 'update': { const positions = await capture(); if (doc) Y.applyUpdate(doc, decode(message.update), 'remote'); await sync(positions); break }
      case 'file':
        if (doc && !files.includes(message.file)) {
          files = [...files, message.file]
          await invoke('Collaboration.addFile', message.file, doc.getText(message.file).toString())
          preview.fileAdded(self!.role, files, message.file)
          await sync(await capture())
        }
        break
      case 'ack': pending.delete(message.sequence); break
      case 'roster':
        members.clear()
        for (const cursor of message.cursors) cursors.set(cursor.id, cursor)
        // The roster follows its snapshot on the same ordered WebSocket.
      case 'members':
      case 'member': {
        const couldWrite = canWrite(), before = self
        const changes: Member[] = message.type !== 'member' ? message.members : [message.member]
        for (const member of changes) {
          if (members.get(member.id)?.online !== member.online) peers.member(member)
          members.set(member.id, member)
          if (!member.online) cursors.delete(member.id)
          if (member.id === self?.id) self = member
        }
        const changed = accessChange(before, self)
        // Before the first connection completes, the snapshot decides what is shown.
        if (phase === 'online' && (changed || (self?.requested && !before?.requested))) { change = changed; accessShown = true }
        inputPermissions(); refresh()
        if (!couldWrite) await shareVisible()
        await presence(); log('info', 'Participants changed', { count: changes.length }); break
      }
      case 'preview': case 'preview-close': case 'preview-event': case 'preview-request': preview.receive(message); break
      case 'cursor':
        if (message.sequence > (cursors.get(message.id)?.sequence ?? -1)) { cursors.set(message.id, message); await presence() } break
      case 'error':
        log('info', 'Server rejected operation', { reason: message.message })
        if (message.message === 'Invalid credentials') { connected = false; credentials = undefined; sessionStorage.removeItem('collaboration.credentials'); inputPermissions(); setPhase('ended'); void preview.leave() }
        else if (pending.size) { connected = false; inputPermissions(); setPhase('offline'); connect() }
    }
  })
}
worker.onmessage = event => handleTransport(event.data)
async function enter(path: string, data: Record<string, unknown>) {
  const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error)
  credentials = result
  self = undefined; change = undefined; info = undefined; sessionShown = false; dismissed.clear(); setPhase('connecting')
  if (!development) sessionStorage.setItem('collaboration.credentials', JSON.stringify(credentials))
  connect()
}
async function importProject() {
  const input = document.createElement('input'); input.type = 'file'; input.webkitdirectory = true; input.multiple = true
  const selected = await new Promise<File[]>((resolve) => { input.onchange = () => resolve(Array.from(input.files ?? [])); input.oncancel = () => resolve([]); input.click() })
  if (!selected.length) return undefined
  if (selected.length > 100 || selected.reduce((n, f) => n + f.size, 0) > 500_000) throw new Error('Project limit: 100 text files / 500 kB')
  return Object.fromEntries(await Promise.all(selected.map(async file => { const text = await file.text(); if (text.includes('\0')) throw new Error('Only text files are supported'); return [file.webkitRelativePath.split('/').slice(1).join('/'), text] })))
}
const failed = (task: string) => (error: unknown): never => {
  inform(`Could not ${task}. ${error instanceof Error ? error.message : String(error)}.`)
  throw error
}
async function action(id?: string, args: any = {}) {
  if (!id) {
    const choices: NoticeAction[] = credentials ? sessionActions(accessView(), { preview: files.some(isPreviewFile) }) : ['Host project', 'Host folder', 'Join project'].map(id => ({ id, label: id }))
    const choice: NoticeAction | undefined = await invoke('Collaboration.pick', choices)
    if (!choice) return
    id = choice.id; args = choice.args ?? args
  }
  switch (id) {
    case 'Host project': case 'Host folder': case 'Join project': {
      const name = args.name ?? await invoke('Collaboration.input', { placeholder: 'Your name', value: 'Collaborator' })
      if (!name) return
      if (id === 'Join project') {
        const session = args.session ?? (location.hash.slice(1) || await invoke('Collaboration.input', { placeholder: 'Invitation UUID' }))
        if (session) await enter('/api/join', { name, session }).catch(failed('join the project'))
      } else {
        const project = args.files ?? (id === 'Host folder' ? await importProject().catch(failed('read the folder')) : undefined)
        await enter('/api/create', { name, files: project }).catch(failed('host the project'))
      }
      break
    }
    case 'Participants': {
      const selected = await invoke('Collaboration.pick', participantItems(accessView()))
      if (self?.role === 'host' && selected?.id && selected.id !== self.id) { const member = members.get(selected.id)!; send({ type: 'permission', id: member.id, role: member.role === 'writer' ? 'reader' : 'writer' }) }
      break
    }
    case 'Permission': if (self?.role === 'host') send({ type: 'permission', id: args.id, role: args.role }); break
    case 'Request write access': send({ type: 'request-write' }); break
    case 'Open HTML preview': {
      const file = args.file ?? (isPreviewFile(currentFile) ? currentFile : files.find(isPreviewFile))
      if (file) await preview.open(file)
      break
    }
    case 'Copy invitation': {
      if (!credentials) break
      const invitation = `${location.origin}/#${credentials.session}`
      // Browsers offer no clipboard to pages from other machines without HTTPS.
      const copied = await Promise.resolve().then(() => navigator.clipboard.writeText(invitation)).then(() => true, () => false)
      inform(copied ? 'Invitation copied. People who open the link can read the project and ask for write access.' : `Copy this invitation: ${invitation}`)
      break
    }
    case 'Log verbosity': {
      const selected = args.level ?? await invoke('Collaboration.pick', ['off', 'info', 'debug', 'trace'].map(label => ({ label })))
      if (selected) { logLevel = typeof selected === 'string' ? selected : selected.label; localStorage.setItem('collaboration.logLevel', logLevel) } break
    }
    case 'Clear output': lines.length = 0; await invoke('Collaboration.log', ''); break
    case 'Show Output': await invoke('Collaboration.output'); break
    case 'Download file': {
      if (!doc || !currentFile) return
      const url = URL.createObjectURL(new Blob([sharedText(currentFile)?.toString() ?? await invoke('Collaboration.readFile', currentFile)], { type: 'text/plain' }))
      const link = document.createElement('a'); link.href = url; link.download = currentFile.split('/').at(-1)!; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); break
    }
    case 'Leave': generation++; credentials = undefined; connected = false; clearTimeout(reconnectTimer); peers.reset(); worker.postMessage({ type: 'disconnect' }); doc?.destroy(); doc = undefined; sessionStorage.removeItem('collaboration.credentials'); cursors.clear(); await preview.leave(); await invoke('Collaboration.closeEditors'); for (const overlay of overlays.values()) overlay.remove(); overlays.clear(); inputPermissions(); self = undefined; members.clear(); info = undefined; setPhase('idle'); break
    default: throw new Error(`Unknown collaboration action: ${id}`)
  }
}
// Key bindings are resolved in the renderer worker, while text arrives directly.
// Without this order, text typed right after a key would overtake it and land at
// the old caret or next to a selection instead of replacing it.
let input = Promise.resolve()
function inOrder(operation: () => Promise<unknown>): Promise<void> {
  input = input.then(operation).then(() => {}, console.error)
  return input
}
const bridge = {
  action,
  keyBinding: (identifier: number) => inOrder(() => invoke('Collaboration.keyBinding', identifier)),
  preview: (kind: string, payload: unknown) => preview.notify(kind, payload),
  localUid: (uid: number, command: string, ...args: unknown[]) => inOrder(async () => {
    const editor = (await editors()).find(e => e.uid === uid)
    if (editor) await bridge.local(editor, command.includes('.') ? command : `Editor.${command}`, args, false)
  }),
  local: (editor: Editor, command: string, args: unknown[], preserveFocus: boolean) => enqueue(async () => {
    if (!(await editors()).some(e => e.uid === editor.uid)) return { ...editor, commands: [] }
    await share(editor)
    const file = editorFile(editor), text = sharedText(file)
    const before = await state(editor)
    if (!doc || (!canWrite() && !isReadCommand(command))) {
      if (isEditCommand(command)) editBlocked()
      return invoke('Collaboration.raw', editor, 'Editor.handleBlur', [], true)
    }
    const result = await invoke('Collaboration.raw', editor, command, args, preserveFocus)
    const after = await state(editor)
    if (!canWrite() && after.text !== before.text) await invoke('Collaboration.snapshot', editor, before.text, before.selections)
    else if (text) applyLocalText(text, before.text, after.text)
    currentFile = file; publishCursor(file, after); await presence(); return result
  }),
  snapshot: () => ({ connected, self, members: [...members.values()], invitation: credentials ? `${location.origin}/#${credentials.session}` : '', files, currentFile, texts: Object.fromEntries(files.map(f => [f, doc?.getText(f).toString()])), log: lines.join('\n'), pending: pending.size, preview: { mode: preview.mode, published: preview.published, mirror: preview.mirror } }),
}
Object.assign(globalThis, { lvceCollaboration: bridge })
// Initial content loading and focus during workbench layout do not enter the
// collaboration command queue. Native user input and incoming updates do.
const observer = new MutationObserver(() => { inputPermissions(); followEditors() })
observer.observe(document.body, { subtree: true, childList: true })
refresh()
;({ development } = await fetch('/api/config').then(r => r.json()))
await invoke('Collaboration.log', '')
if (development) await enter('/api/dev', {})
// The user may already have hosted or joined while the configuration loaded.
else if (!credentials) {
  try {
    const saved = JSON.parse(sessionStorage.getItem('collaboration.credentials') ?? 'null')
    if (saved && typeof saved.session === 'string' && typeof saved.token === 'string' && typeof saved.id === 'string' && (!location.hash || saved.session === location.hash.slice(1))) { credentials = saved; setPhase('connecting'); connect() }
  } catch { sessionStorage.removeItem('collaboration.credentials') }
  if (!credentials && location.hash.length > 1) inform('You are invited to a shared project. You can read it right away and ask for write access.', [{ id: 'Join project', label: 'Join' }])
}
// A mirrored form has no page to submit to; the default action would reload the workbench.
document.addEventListener('submit', event => { if (preview.mode === 'guest' && (event.target as Element).closest('.Preview')) event.preventDefault() }, true)
window.addEventListener('beforeunload', () => { clearTimeout(reconnectTimer); preview.dispose(); notices.dispose(); peers.reset(); observer.disconnect(); worker.terminate(); doc?.destroy() })
