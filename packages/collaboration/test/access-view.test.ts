import { test } from 'node:test'
import assert from 'node:assert/strict'
import { accessChange, accessNotice, isEditCommand, isReadCommand, isTypedText, participantItems, requestNotice, sessionActions, sessionNotice, statusItem, type AccessView, type Member } from '../src/access-view.ts'

const member = (name: string, role: Member['role'], more: Partial<Member> = {}): Member => ({ id: name, name, role, color: '#fff', online: true, requested: false, ...more })
const view = (self: Member | undefined, others: Member[], more: Partial<AccessView> = {}): AccessView => ({ phase: 'online', development: false, self, members: self ? [self, ...others] : others, ...more })
const host = member('Ada', 'host'), reader = member('Bo', 'reader'), writer = member('Cy', 'writer')
const labels = (value: AccessView) => sessionActions(value, { preview: false }).map(action => action.label)

test('only commands that change text count as edits', () => {
  for (const command of ['Editor.type', 'Editor.paste', 'Editor.cut', 'Editor.deleteLeft', 'Editor.insertLineBreak', 'Editor.handleTab', 'Editor.unindent', 'Editor.undo', 'Editor.moveLineDown', 'Editor.copyLineDown', 'Editor.toggleLineComment', 'Editor.format']) {
    assert.equal(isEditCommand(command), true, command)
    assert.equal(isReadCommand(command), false, command)
  }
  for (const command of ['Editor.cursorLeft', 'Editor.selectAll', 'Editor.copy', 'Editor.handleMouseDown', 'Editor.handleWheel', 'Editor.cancelSelection']) {
    assert.equal(isEditCommand(command), false, command)
    assert.equal(isReadCommand(command), true, command)
  }
  // Moving a selection with the mouse is not moving a line.
  assert.equal(isEditCommand('Editor.moveSelection'), false)
})
test('typed text is told apart from shortcuts and navigation keys', () => {
  const key = (key: string, more = {}, graph = false) => isTypedText({ key, ctrlKey: false, metaKey: false, altKey: false, getModifierState: name => graph && name === 'AltGraph', ...more })
  assert.equal(key('a'), true); assert.equal(key(' '), true); assert.equal(key('😀'), true)
  assert.equal(key('@', { ctrlKey: true, altKey: true }, true), true)
  for (const name of ['ArrowLeft', 'Shift', 'Escape', 'F2']) assert.equal(key(name), false, name)
  assert.equal(key('c', { ctrlKey: true }), false); assert.equal(key('c', { metaKey: true }), false)
})
test('access changes are derived from the previous and the new state', () => {
  const requested = { ...reader, requested: true }
  assert.equal(accessChange(requested, { ...reader, role: 'writer' }), 'granted')
  assert.equal(accessChange(requested, reader), 'declined')
  assert.equal(accessChange({ ...reader, role: 'writer' }, reader), 'revoked')
  assert.equal(accessChange(reader, requested), undefined)
  assert.equal(accessChange(undefined, reader), undefined)
  // Another session is not a change of access.
  assert.equal(accessChange(requested, { ...reader, id: 'other' }), undefined)
})
test('a guest learns why editing is blocked and what to do', () => {
  const blocked = accessNotice(view(reader, [host]))!
  assert.match(blocked.text, /read-only access\. Ada decides/)
  assert.deepEqual(blocked.actions.map(action => action.id), ['Request write access'])
  assert.deepEqual(accessNotice(view({ ...reader, requested: true }, [host]))!.actions, [])
  assert.match(accessNotice(view(reader, [host]), 'declined')!.text, /declined/)
  assert.match(accessNotice(view(reader, [host]), 'revoked')!.text, /changed your access to read-only/)
  assert.match(accessNotice(view(writer, [host]), 'granted')!.text, /You can edit now/)
  assert.equal(accessNotice(view(writer, [host])), undefined)
  assert.equal(accessNotice(view(host, [])), undefined)
})
test('a lost connection and an absent host are not reported as a pending request', () => {
  const requested = { ...reader, requested: true }, away = { ...host, online: false }
  assert.match(accessNotice(view(requested, [host], { phase: 'offline' }))!.text, /Connection lost/)
  assert.equal(accessNotice(view(reader, [host], { phase: 'connecting' })), undefined)
  // An invited host can return and answer. In development, nobody can.
  assert.match(accessNotice(view(requested, [away]))!.text, /Ada is offline and will see your request/)
  assert.equal(accessNotice(view(reader, [away]))!.actions.length, 1)
  const development = accessNotice(view(requested, [away], { development: true }))!
  assert.match(development.text, /The host left/); assert.deepEqual(development.actions, [])
  assert.match(statusItem(view(requested, [away])).text, /host offline/)
})
test('the host sees one request at a time and can postpone it', () => {
  const first = { ...reader, requested: true }, second = member('Di', 'reader', { requested: true })
  const value = view(host, [first, second, member('Ed', 'reader', { requested: true, online: false })])
  assert.match(requestNotice(value, new Set())!.text, /^Bo asks for write access\. 1 more waiting\.$/)
  assert.deepEqual(requestNotice(value, new Set())!.actions.map(action => [action.label, action.args]), [['Allow', { id: 'Bo', role: 'writer' }], ['Decline', { id: 'Bo', role: 'reader' }]])
  assert.equal(requestNotice(value, new Set(['Bo']))!.key, 'request:Di')
  assert.equal(requestNotice(value, new Set(['Bo', 'Di'])), undefined)
  assert.equal(requestNotice(view(first, [host, second]), new Set()), undefined)
  assert.equal(requestNotice({ ...value, arrivals: ['Di', 'Bo'] }, new Set())!.key, 'request:Di')
  // Postponed requests stay reachable.
  assert.match(statusItem(value).text, /2 requests/)
  assert.deepEqual(labels(value).slice(0, 2), ['Allow Bo to edit', 'Decline request of Bo'])
})
test('session controls offer only what applies to the role', () => {
  assert.equal(labels(view(reader, [host]))[0], 'Request write access')
  for (const value of [view(writer, [host]), view(host, [reader]), view({ ...reader, requested: true }, [host]), view(reader, [host], { phase: 'offline' }), view(reader, [{ ...host, online: false }], { development: true })]) assert.ok(!labels(value).includes('Request write access'))
  assert.deepEqual(participantItems(view(host, [reader, writer])).map(item => item.label), ['Ada · host · you', 'Bo · read-only · select to allow editing', 'Cy · can edit · select to make read-only'])
  assert.deepEqual(participantItems(view(reader, [host])).map(item => item.label), ['Bo · read-only · you', 'Ada · host'])
})
test('an ended session explains how to continue', () => {
  assert.match(sessionNotice(view(reader, [host], { phase: 'replaced' }))!.text, /another window/)
  assert.deepEqual(sessionNotice(view(reader, [host], { phase: 'ended', development: true }))!.actions.map(action => action.id), ['Reload'])
  assert.equal(sessionNotice(view(reader, [host])), undefined)
})
