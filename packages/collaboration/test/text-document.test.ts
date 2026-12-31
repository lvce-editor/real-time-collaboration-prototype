import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { patchEditorSource } from '../../build/scripts/editor-patch.ts'

const patch = await readFile(new URL('../../build/patches/text-document.js', import.meta.url), 'utf8')
const artifact = new URL('./static/6803dac/packages/editor-worker/dist/editorWorkerMain.js', import.meta.resolve('@lvce-editor/static-server/package.json'))

test('the commands are added to the supported editor worker only', async () => {
  const source = await readFile(artifact, 'utf8'), patched = patchEditorSource(source, '19.89.9', patch)
  for (const name of ['applyEdits', 'getOpen', 'observe', 'setReadOnly', 'unobserve']) assert.equal(patched.split(`'TextDocument.${name}':`).length, 2)
  assert.throws(() => patchEditorSource(source, '19.89.10', patch), /Unsupported LVCE/)
  assert.throws(() => patchEditorSource('const commandMap = {}', '19.89.9', patch), /Unsupported LVCE/)
  // Not applied twice.
  assert.throws(() => patchEditorSource(patched, '19.89.9', patch), /missing unique hook/)
})

// The part of the editor worker that the commands rely on.
function editorWorker() {
  const editors = new Map<number, any>(), calls: any[] = []
  let answer = (): Promise<void> => Promise.resolve()
  const context = vm.createContext({
    console, queueMicrotask, Uint32Array,
    get$a: (uid: number) => editors.get(uid),
    getEditor$1: (uid: number) => editors.get(uid).newState,
    invoke$8: (_application: unknown, _method: string, command: string, events: unknown[]) => { calls.push([command, ...structuredClone(events)]); return answer() },
    invoke$e: async () => { worker.duringRender() },
    selectionsEqual: (a: any, b: any) => String([...a]) === String([...b]),
    setText$1: (editor: any, text: string) => ({ ...editor, lines: text.split('\n') }),
    emptyIncrementalEdits: [],
    wrapCommand$1: (command: (editor: any) => any) => async (uid: number) => { set(await command(editors.get(uid).newState)) },
  })
  vm.runInContext(patch, context)
  const run = (code: string): any => vm.runInContext(code, context)
  const update = run('updateTextDocument')
  const set = (editor: any): void => {
    const previous = editors.get(editor.uid)?.newState
    editors.set(editor.uid, { newState: editor })
    update(previous, editor)
  }
  const open = (uid: number, text: string, uri = 'memfs:///project/a.txt'): void => set({ uid, uri, lines: text.split('\n'), selections: new Uint32Array(4), deltaX: 0, deltaY: 0, rowHeight: 20, charWidth: 9 })
  const change = (uid: number, more: Record<string, unknown>): void => set({ ...editors.get(uid).newState, ...more })
  const reported = async (): Promise<any[]> => {
    await new Promise(resolve => setTimeout(resolve, 5))
    return calls.splice(0).flatMap(([, ...events]) => events)
  }
  const worker = { open, change, reported, run, calls, duringRender: () => {}, editor: (uid: number) => editors.get(uid).newState, answerWith: (next: typeof answer) => { answer = next } }
  return worker
}
const uri = 'memfs:///project/a.txt'

test('observers follow open, edited and closed documents below their folder', async () => {
  const worker = editorWorker()
  worker.open(1, 'one\ntwo'); worker.open(9, 'private', 'memfs:///other/a.txt')
  worker.run('observeTextDocuments')('memfs:///project/', 'test.documents')
  const [opened, selection, ...others] = await worker.reported()
  assert.deepEqual([opened.type, opened.uri, opened.text, opened.version, selection.type, selection.uid, others.length], ['open', uri, 'one\ntwo', 1, 'selection', 1, 0])
  worker.change(1, { lines: ['one', 'x', 'two'], selections: new Uint32Array([1, 1, 1, 1]) })
  const [edited, moved] = await worker.reported()
  assert.deepEqual(edited, { type: 'change', uri, version: 2, edit: { offset: 3, deleted: 0, inserted: '\nx' } })
  assert.deepEqual([moved.selections, moved.version, moved.moved], [[1, 1, 1, 1], 2, false])
  worker.change(9, { lines: ['changed'] })
  worker.change(1, { focused: true })
  assert.deepEqual(await worker.reported(), [])
  worker.run('closeTextDocument')(worker.editor(1))
  assert.deepEqual((await worker.reported()).map(event => event.type), ['close'])
})
test('an edit is reported as the smallest replacement that produces the text', async () => {
  const texts = ['', 'a', 'a\n', '\n', '\n\n', 'one\ntwo\nthree', 'one\nthree', 'one\ntwo', 'two\nthree', 'one two\nthree', 'aaaa', 'aa\naa', 'aa\naa\naa', 'x\none\ntwo\nthree\ny']
  const difference = editorWorker().run('getTextDocumentEdit')
  for (const before of texts) for (const after of texts) {
    const { deleted, inserted, offset } = difference(before.split('\n'), after.split('\n'))
    assert.equal(before.slice(0, offset) + inserted + before.slice(offset + deleted), after, JSON.stringify([before, after]))
  }
})
test('events are delivered in order, one request at a time, with only the last selection', async () => {
  const worker = editorWorker()
  let release = (): void => {}
  worker.answerWith(() => new Promise(resolve => { release = resolve }))
  worker.run('observeTextDocuments')('memfs:///project/', 'test.documents')
  worker.open(1, 'a')
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(worker.calls.length, 1)
  for (const text of ['ab', 'abc']) worker.change(1, { lines: [text], selections: new Uint32Array([0, text.length, 0, text.length]) })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(worker.calls.length, 1)
  worker.answerWith(() => Promise.resolve()); release()
  await new Promise(resolve => setTimeout(resolve, 5))
  const [, [command, ...events]] = worker.calls
  assert.equal(command, 'test.documents')
  assert.deepEqual(events.map((event: any) => event.type), ['change', 'change', 'selection'])
  assert.deepEqual(events.slice(0, 2).map((event: any) => [event.version, event.edit.inserted]), [[2, 'b'], [3, 'c']])
  assert.deepEqual(events[2].selections, [0, 3, 0, 3])
})
test('edits apply to the version they were computed for and keep every cursor in place', async () => {
  const worker = editorWorker()
  worker.open(1, 'one\ntwo'); worker.open(2, 'one\ntwo')
  worker.change(1, { selections: new Uint32Array([1, 1, 1, 2]) })
  worker.run('observeTextDocuments')('memfs:///project/', 'test.documents')
  await worker.reported()
  const apply = worker.run('applyTextDocumentEdits')
  const edits = [{ offset: 0, deleted: 0, inserted: 'zero\n' }, { offset: 4, deleted: 1, inserted: 'T' }]
  // In another realm, so only the values are compared.
  assert.deepEqual({ ...await apply(uri, 1, edits) }, { applied: true, version: 2 })
  assert.deepEqual([...worker.editor(1).lines], ['zero', 'one', 'Two'])
  assert.deepEqual([...worker.editor(1).selections], [2, 1, 2, 2])
  // The caller knows its own edit. Only positions are reported.
  assert.deepEqual([...new Set((await worker.reported()).map(event => event.type))], ['selection'])
  assert.deepEqual({ ...await apply(uri, 1, edits) }, { applied: false, version: 2 })
  assert.deepEqual([...worker.editor(1).lines], ['zero', 'one', 'Two'])
  assert.deepEqual({ ...await apply('memfs:///project/missing.txt', 1, edits) }, { applied: false, version: 0 })
})
test('an applied edit has its own version, also when the user types before it is confirmed', async () => {
  const worker = editorWorker()
  worker.open(1, 'a')
  worker.duringRender = () => worker.change(1, { lines: ['remote ab'] })
  assert.deepEqual({ ...await worker.run('applyTextDocumentEdits')(uri, 1, [{ offset: 0, deleted: 0, inserted: 'remote ' }]) }, { applied: true, version: 2 })
  assert.deepEqual([...worker.run('getOpenTextDocuments')()].map(document => [document.version, document.text]), [[3, 'remote ab']])
})
test('read-only applies to a folder and blocked edits are reported', async () => {
  const worker = editorWorker()
  worker.open(1, 'a'); worker.open(9, 'b', 'memfs:///other/a.txt')
  worker.run('observeTextDocuments')('memfs:///project/', 'test.documents'); await worker.reported()
  const isReadOnly = (uid: number): boolean => worker.run('isTextDocumentReadOnly')(worker.editor(uid))
  worker.run('setTextDocumentsReadOnly')('memfs:///project/', true)
  assert.deepEqual([isReadOnly(1), isReadOnly(9)], [true, false])
  worker.run('reportBlockedEdit')(worker.editor(1))
  assert.deepEqual(await worker.reported(), [{ type: 'blocked', uri }])
  worker.run('setTextDocumentsReadOnly')('memfs:///project/', false)
  assert.equal(isReadOnly(1), false)
})
