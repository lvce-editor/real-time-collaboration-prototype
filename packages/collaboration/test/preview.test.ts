import assert from 'node:assert/strict'
import test from 'node:test'
import { maxPreviewLength, parsePreviewEvent, parsePreviewState, sanitizePreviewDom, type PreviewNode } from '../src/preview-protocol.ts'
import { PreviewSession } from '../src/preview-session.ts'

const files = ['index.html', 'style.css']
const node = (type: number, childCount = 0, props = {}): PreviewNode => ({ type, childCount, ...props })
const state = (revision = 1, dom = [node(4, 1), node(12, 0, { text: `revision ${revision}` })], id = 'a') => ({ id, revision, file: 'index.html', css: [], dom })
const settle = () => new Promise(resolve => setTimeout(resolve, 120))

function create(remembered = '') {
  const calls: any[][] = [], sent: any[] = []
  const session = new PreviewSession({
    invoke: async (...args) => { calls.push(args); return args[0] === 'Collaboration.previewClose' ? 1 : undefined },
    send: message => { sent.push(message) },
    log: () => {},
    remember: file => { remembered = file },
    recall: () => remembered,
  })
  return { session, calls, sent, methods: () => calls.map(call => call[0].replace('Collaboration.preview', '')) }
}

test('preview states need a shared HTML file, a consistent tree and a bounded size', () => {
  assert.deepEqual(parsePreviewState({ ...state(), extra: 1 }, files), state())
  for (const invalid of [undefined, { ...state(), id: '' }, { ...state(), revision: -1 }, { ...state(), file: 'style.css' }, { ...state(), file: 'other.html' }, { ...state(), css: [1] }, state(1, [node(4, 2), node(4)]), state(1, [node(4, -1)]), state(1, [node(12, 1), node(4)]), state(1, [node(4, 0, { text: 'x'.repeat(maxPreviewLength + 1000) })])]) {
    assert.throws(() => parsePreviewState(invalid, files), /preview/i)
  }
  assert.doesNotThrow(() => parsePreviewState(state(1, [node(4, 2), node(4, 1), node(8), node(4), node(8)]), files))
})
test('preview events are limited to input on one element', () => {
  assert.deepEqual(parsePreviewEvent({ id: 'a', method: 'handleClick', args: ['e1', 2, 3], extra: 1 }), { id: 'a', method: 'handleClick', args: ['e1', 2, 3] })
  // Element, position in the preview, offset and mouse button.
  const pointer = { id: 'a', method: 'handlePointerdown', args: ['e1', 2, 3, 0, 0, 1] }
  assert.deepEqual(parsePreviewEvent(pointer), pointer)
  assert.throws(() => parsePreviewEvent({ ...pointer, args: [...pointer.args, 1] }), /Invalid preview event/)
  for (const invalid of [undefined, { id: 'a', method: 'loadContent', args: ['e1'] }, { id: 'a', method: 'handleClick', args: [] }, { id: 'a', method: 'handleClick', args: [{}] }, { id: 'a', method: 'handleInput', args: ['e1', 'x'.repeat(10_001)] }]) {
    assert.throws(() => parsePreviewEvent(invalid), /Invalid preview event/)
  }
})
test('mirrored nodes keep structure but cannot embed documents, handlers or workbench views', () => {
  const [frame, reference, link, hash, image, button] = sanitizePreviewDom([
    node(68, 0, { srcdoc: '<script></script>', src: 'https://example.com' }),
    node(100, 0, { uid: 1 }),
    node(53, 0, { href: 'https://example.com', className: 'a' }),
    node(53, 0, { href: '#other-session' }),
    node(17, 0, { src: 'javascript:alert(1)' }),
    node(1, 0, { className: 'cell', 'data-id': 'e1', onclick: 'x()', onClick: 1, innerHTML: '<b>', autofocus: '', style: 'color: red', value: {} }),
  ])
  assert.deepEqual(frame, node(4, 0, { src: 'https://example.com' }))
  assert.deepEqual(reference, node(4))
  assert.deepEqual(link, node(53, 0, { href: 'https://example.com', target: '_blank', rel: 'noopener noreferrer', className: 'a' }))
  assert.deepEqual(hash, node(53))
  assert.deepEqual(image, node(17))
  assert.deepEqual(button, node(1, 0, { className: 'cell', 'data-id': 'e1', style: 'color: red' }))
})
test('host combines rapid renders, skips unchanged ones and starts a new preview per file', async () => {
  const { session, sent } = create()
  await session.start('host', [...files, 'other.html'])
  const render = (text: string, file = 'index.html') => session.notify('publish', { uid: 1, file, css: [], dom: [node(12, 0, { text })] })
  render('a'); render('b'); await settle()
  render('b'); await settle()
  render('c'); await settle()
  assert.deepEqual(sent.map(message => [message.type, message.preview.revision, message.preview.dom[0].text]), [['preview', 1, 'b'], ['preview', 2, 'c']])
  render('c', 'other.html'); await settle()
  assert.notEqual(sent[2].preview.id, sent[1].preview.id)
  session.republish(); assert.deepEqual(sent[3], sent[2])
  render('d', 'other.html'); session.notify('close', undefined); await settle()
  assert.deepEqual(sent.slice(4), [{ type: 'preview-close', id: sent[2].preview.id }])
})
test('guest applies newer states in order and opens each preview once', async () => {
  const { session, calls, methods } = create()
  await session.start('reader', files, state(2))
  session.receive({ type: 'preview', preview: state(1) })
  session.receive({ type: 'preview', preview: state(3) })
  await settle()
  assert.deepEqual(methods(), ['SetMode', 'Mirror', 'Open', 'Mirror'])
  assert.equal(calls.at(-1)![1].revision, 3)
  session.receive({ type: 'preview-close', id: 'a' }); session.receive({ type: 'preview', preview: state(3) }); await settle()
  assert.deepEqual(methods().slice(4), ['Close', 'Mirror', 'Mirror', 'Open'])
})
test('a late preview waits until the first editor is open', async () => {
  const { session, methods } = create()
  let opened = () => {}
  const started = session.start('reader', files, state(1), new Promise<void>(resolve => { opened = resolve }))
  session.receive({ type: 'preview', preview: state(2) }); await settle()
  assert.deepEqual(methods(), ['SetMode'])
  opened(); await started; await settle()
  assert.deepEqual(methods(), ['SetMode', 'Mirror', 'Open', 'Mirror'])
})
test('a reloaded host opens its preview again unless it was closed', async () => {
  const reloaded = create('index.html')
  await reloaded.session.start('host', files)
  assert.deepEqual(reloaded.calls.at(-1), ['Collaboration.previewOpen', 'index.html'])
  reloaded.session.notify('publish', { uid: 1, file: 'index.html', css: [], dom: [] }); await settle()
  reloaded.session.notify('close', undefined)
  await reloaded.session.start('host', files)
  assert.deepEqual(reloaded.methods(), ['SetMode', 'Open'])
})
test('events are forwarded for the mirrored preview and applied only to the running one', async () => {
  const guest = create(), host = create()
  await guest.session.start('reader', files, state())
  guest.session.notify('event', { method: 'handleClick', args: ['e1', 1, 2] })
  guest.session.notify('event', { method: 'handleMousemove', args: ['e1', 1, 2] })
  guest.session.notify('event', { method: 'handleClick', args: [undefined, 1, 2] })
  assert.deepEqual(guest.sent, [{ type: 'preview-event', event: { id: 'a', method: 'handleClick', args: ['e1', 1, 2] } }])
  await host.session.start('host', files)
  host.session.notify('publish', { uid: 1, file: 'index.html', css: [], dom: [] }); await settle()
  const { id } = host.session.published!
  for (const [target, element] of [[id, 'e1'], ['closed', 'e2'], [id, 'e3']]) host.session.receive({ type: 'preview-event', event: { id: target, method: 'handleClick', args: [element] } })
  assert.deepEqual(host.calls.filter(call => call[0] === 'Collaboration.previewEvent').map(call => call[2][0]), ['e1', 'e3'])
})
test('host refreshes with the latest text of all files changed meanwhile', async () => {
  const { session, calls } = create()
  await session.start('host', files)
  session.fileChanged('style.css', 'a'); session.fileChanged('style.css', 'b'); session.fileChanged('index.html', 'c'); session.fileChanged('style.css', 'd')
  await settle()
  assert.deepEqual(calls.slice(1), [['Collaboration.previewFilesChanged', { 'style.css': 'a' }], ['Collaboration.previewFilesChanged', { 'style.css': 'd', 'index.html': 'c' }]])
})
test('projects without HTML and finished sessions do not use the preview', async () => {
  const { session, calls, methods } = create()
  await session.start('host', ['README.md']); session.fileChanged('README.md', 'text'); await session.leave()
  assert.deepEqual(calls, [])
  await session.start('host', files); await session.leave()
  assert.deepEqual(methods(), ['SetMode', 'Close', 'SetMode'])
  assert.equal(calls.at(-1)![1], '')
})
