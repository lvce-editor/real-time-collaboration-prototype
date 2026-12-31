// What the user is told about their own access and about the requests of others.
// Everything here is derived from the authoritative state, so a reconnect or a
// change made elsewhere cannot leave an outdated message behind.
export type Member = { id: string; name: string; role: 'host' | 'writer' | 'reader'; color: string; online: boolean; requested: boolean }
// `connecting` is the first connection, `offline` a lost one that is retried.
export type Phase = 'idle' | 'connecting' | 'online' | 'offline' | 'replaced' | 'ended'
export type AccessChange = 'granted' | 'declined' | 'revoked'
export type NoticeAction = { id: string; label: string; args?: Record<string, unknown> }
export type Notice = { key: string; text: string; actions: NoticeAction[]; timeout?: number }
export type StatusItem = { icon: string; text: string; tooltip: string }
export type AccessView = {
  phase: Phase
  development: boolean
  self: Member | undefined
  members: readonly Member[]
  /** Ids of requesting members, first request first. */
  arrivals?: readonly string[]
}

// Commands that change text. Selecting, scrolling and copying are not attempts to edit.
const editCommand = /\.(type|paste|cut|delete|insert|indent|unindent|unIndent|handleTab|handleBeforeInput|composition(Start|Update)|undo|redo|copyLine|moveLine|toggle(Line|Block)?Comment|format|organizeImports|sortLines|brace|tabCompletion|openCompletion|openRename|openCodeGenerator|openColorPicker|acceptMergeConflict|replaceRange|setText|setEndOfLine|setIndentation|applyEdit|applyDocumentEdits|applyWorkspaceEdit)/
export const isEditCommand = (command: string): boolean => editCommand.test(command)
// Read-only participants may run these. Any other command stays blocked.
const readCommand = /\.(cursor|select|copy$|cancelSelection|goToBracket|handle(Mouse|Pointer|ScrollBar|Wheel|Focus|Blur|KeyUp)|resize)/
export const isReadCommand = (command: string): boolean => readCommand.test(command)

// Typed characters never reach the editor commands, because the input is read-only.
export function isTypedText(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'getModifierState'>): boolean {
  if (event.getModifierState('AltGraph')) return [...event.key].length === 1
  return !event.ctrlKey && !event.metaKey && !event.altKey && [...event.key].length === 1
}

export function accessChange(before: Member | undefined, after: Member | undefined): AccessChange | undefined {
  if (!before || !after || before.id !== after.id) return undefined
  if (before.role === 'reader' && after.role === 'writer') return 'granted'
  if (before.role === 'writer' && after.role === 'reader') return 'revoked'
  if (before.requested && !after.requested && after.role === 'reader') return 'declined'
  return undefined
}

const hostOf = (view: AccessView) => view.members.find(member => member.role === 'host')
// In a development session a reloaded page is a new participant, so an absent
// host does not come back. Invited hosts keep their credentials and can return.
const canRequest = (view: AccessView) => view.phase === 'online' && view.self?.role === 'reader' && !view.self.requested && (!view.development || !!hostOf(view)?.online)
// In order of arrival, so that a new request never replaces the one being answered.
export function requests({ arrivals = [], members, phase, self }: AccessView): Member[] {
  if (phase !== 'online' || self?.role !== 'host') return []
  return members.filter(member => member.requested && member.online && member.role === 'reader').sort((a, b) => arrivals.indexOf(a.id) - arrivals.indexOf(b.id))
}

const askForAccess = (label = 'Request write access'): NoticeAction => ({ id: 'Request write access', label })
const hostGone = 'The host left, so nobody can grant write access. Restart the dev server to start a new session.'

export function accessNotice(view: AccessView, change?: AccessChange): Notice | undefined {
  const { phase, self, development } = view
  const key = 'access'
  if (phase === 'offline') return { key, text: 'Connection lost. Editing is paused until you are reconnected.', actions: [] }
  if (phase !== 'online' || !self) return undefined
  const host = hostOf(view), name = host?.name ?? 'The host'
  if (self.role === 'writer') return change === 'granted' ? { key, text: `${name} gave you write access. You can edit now.`, actions: [], timeout: 6000 } : undefined
  if (self.role !== 'reader') return undefined
  if (development && !host?.online) return { key, text: `You have read-only access. ${hostGone}`, actions: [] }
  if (self.requested) {
    return host?.online
      ? { key, text: `You asked ${name} for write access. You can edit once they allow it.`, actions: [], timeout: 10_000 }
      : { key, text: `${name} is offline and will see your request for write access when they return.`, actions: [], timeout: 10_000 }
  }
  const absent = host?.online ? '' : ` ${name} is offline and will see your request when they return.`
  if (change === 'declined') return { key, text: `${name} declined your request for write access.${absent}`, actions: [askForAccess('Ask again')] }
  if (change === 'revoked') return { key, text: `${name} changed your access to read-only.${absent}`, actions: [askForAccess()] }
  return { key, text: `You have read-only access. ${name} decides who can edit.${absent}`, actions: [askForAccess()], timeout: 12_000 }
}

// One request at a time keeps the editor visible. The next one follows an answer.
export function requestNotice(view: AccessView, dismissed: ReadonlySet<string>): Notice | undefined {
  const open = requests(view).filter(member => !dismissed.has(member.id))
  if (!open.length) return undefined
  const [{ id, name }] = open
  const more = open.length > 1 ? ` ${open.length - 1} more waiting.` : ''
  return { key: `request:${id}`, text: `${name} asks for write access.${more}`, actions: [
    { id: 'Permission', label: 'Allow', args: { id, role: 'writer' } },
    { id: 'Permission', label: 'Decline', args: { id, role: 'reader' } },
  ] }
}

export function sessionNotice({ phase, development }: AccessView): Notice | undefined {
  if (phase === 'replaced') return { key: 'session', text: 'This session was opened in another window. Editing is paused here.', actions: [] }
  if (phase === 'ended') {
    return development
      ? { key: 'session', text: 'The dev server was restarted and this session ended. Reload to join the new one.', actions: [{ id: 'Reload', label: 'Reload' }] }
      : { key: 'session', text: 'This session is no longer available. It expired or the server was restarted.', actions: [] }
  }
  return undefined
}

export function statusItem(view: AccessView): StatusItem {
  const { phase, self } = view
  const more = 'Select for session controls.'
  switch (phase) {
    case 'idle': return { icon: 'MaskIconAccount', text: 'Collaborate', tooltip: 'Host or join a shared project' }
    case 'connecting': return { icon: 'MaskIconSync', text: 'Connecting', tooltip: 'Collaboration: connecting to the session' }
    case 'offline': return { icon: 'MaskIconWarning', text: 'Reconnecting', tooltip: 'Collaboration: connection lost, editing is paused' }
    case 'replaced': return { icon: 'MaskIconWarning', text: 'Open elsewhere', tooltip: 'Collaboration: this session is open in another window' }
    case 'ended': return { icon: 'MaskIconWarning', text: 'Session ended', tooltip: `Collaboration: this session is no longer available. ${more}` }
  }
  if (!self) return { icon: 'MaskIconSync', text: 'Connecting', tooltip: 'Collaboration: connecting to the session' }
  const online = view.members.filter(member => member.online).length
  if (self.role === 'host') {
    const waiting = requests(view).length
    const detail = waiting ? `${waiting} ${waiting === 1 ? 'request' : 'requests'}` : `${online} online`
    return { icon: 'MaskIconAccount', text: `${self.name}: Host, ${detail}`, tooltip: `Collaboration: you are the host. ${waiting ? `Requests for write access: ${waiting}. ` : ''}${more}` }
  }
  if (self.role === 'writer') return { icon: 'MaskIconEdit', text: `${self.name}: Can edit`, tooltip: `Collaboration: you can edit. ${more}` }
  const absent = !hostOf(view)?.online
  const detail = absent ? ', host offline' : self.requested ? ', access requested' : ''
  return { icon: 'MaskIconLock', text: `${self.name}: Read-only${detail}`, tooltip: `Collaboration: you can read but not edit. ${more}` }
}

const roles = { host: 'host', writer: 'can edit', reader: 'read-only' }
export function participantItems(view: AccessView): { id: string; label: string }[] {
  return view.members.map(({ id, name, online, requested, role }) => {
    const details = [roles[role], ...(online ? [] : ['offline']), ...(requested ? ['asks for write access'] : [])]
    if (id === view.self?.id) details.push('you')
    // Tell the host what selecting a person does.
    else if (view.self?.role === 'host') details.push(role === 'writer' ? 'select to make read-only' : 'select to allow editing')
    return { id, label: `${name} · ${details.join(' · ')}` }
  })
}

export function sessionActions(view: AccessView, { preview }: { preview: boolean }): NoticeAction[] {
  const plain = (...ids: string[]): NoticeAction[] => ids.map(id => ({ id, label: id }))
  return [
    ...requests(view).slice(0, 5).flatMap(({ id, name }) => [
      { id: 'Permission', label: `Allow ${name} to edit`, args: { id, role: 'writer' } },
      { id: 'Permission', label: `Decline request of ${name}`, args: { id, role: 'reader' } },
    ]),
    ...(canRequest(view) ? [askForAccess()] : []),
    ...plain('Participants', 'Copy invitation', ...(preview ? ['Open HTML preview'] : []), 'Download file', 'Log verbosity', 'Show Output', 'Leave'),
  ]
}
