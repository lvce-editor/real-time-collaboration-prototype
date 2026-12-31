import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { localOrigin } from '../src/binding.ts'
import { applyEdit, DocumentSync, editBetween, editsOf, rebaseEdit, type TextEdit } from '../src/document-sync.ts'

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

/** Behaves like the `TextDocument` commands of the editor worker: edits for an old version are refused. */
class FakeEditor {
  version = 1
  text: string
  edits: TextEdit[][] = []
  delay = async () => {}
  sync: DocumentSync
  file: string
  constructor(sync: () => DocumentSync, file: string, text: string) {
    this.text = text; this.file = file
    this.sync = sync()
  }
  type(edit: TextEdit, late = Promise.resolve()) {
    this.text = applyEdit(this.text, edit)
    const version = ++this.version
    return late.then(() => this.sync.changed(this.file, version, edit))
  }
  async apply(version: number, edits: readonly TextEdit[]) {
    await this.delay()
    const applied = version === this.version
    if (applied) {
      for (const edit of edits.slice().reverse()) this.text = applyEdit(this.text, edit)
      this.version++
      this.edits.push([...edits])
    }
    const result = { applied, version: this.version }
    await this.delay()
    return result
  }
}
function open(doc: Y.Doc, text = doc.getText('file').toString(), shared = (_file: string) => true) {
  let editor: FakeEditor
  const errors: unknown[] = []
  const sync = new DocumentSync({ applyEdits: (_file, version, edits) => editor.apply(version, edits), onError: error => errors.push(error), onSynced: () => {} })
  editor = new FakeEditor(() => sync, 'file', text)
  sync.attach(doc, shared)
  sync.opened('file', 1, text)
  return { editor, sync, errors }
}
const docWith = (text: string) => { const doc = new Y.Doc(); doc.getText('file').insert(0, text); return doc }

test('describes changes as edits', () => {
  assert.deepEqual(editBetween('abc', 'abXc'), { offset: 2, deleted: 0, inserted: 'X' })
  assert.deepEqual(editBetween('aaa', 'aa'), { offset: 2, deleted: 1, inserted: '' })
  assert.deepEqual(editsOf([{ retain: 2 }, { insert: 'xy' }, { delete: 3 }, { retain: 1 }, { delete: 1 }]), [{ offset: 2, deleted: 3, inserted: 'xy' }, { offset: 6, deleted: 1, inserted: '' }])
  assert.deepEqual(rebaseEdit({ offset: 5, deleted: 1, inserted: 'Z' }, { offset: 0, deleted: 2, inserted: 'abcd' }), { offset: 7, deleted: 1, inserted: 'Z' })
})

test('local edits reach the project and remote edits reach the editor', async () => {
  const doc = docWith('hello')
  const origins: unknown[] = []
  doc.on('update', (_update, origin) => origins.push(origin))
  const { editor, sync } = open(doc)
  await settle()
  assert.deepEqual(editor.edits, [], 'equal text is not written again')
  await editor.type({ offset: 5, deleted: 0, inserted: '!' })
  assert.equal(doc.getText('file').toString(), 'hello!')
  assert.deepEqual(origins, [localOrigin])
  doc.getText('file').insert(0, '>')
  sync.refresh('file')
  await settle()
  assert.equal(editor.text, '>hello!')
  assert.deepEqual(editor.edits, [[{ offset: 0, deleted: 0, inserted: '>' }]])
  assert.equal(origins.length, 2, 'an applied remote edit is not sent again')
  doc.destroy()
})

test('a remote edit computed before a local edit arrived is refused and applied again', async () => {
  const doc = docWith('abc')
  const { editor, sync } = open(doc)
  await settle()
  let arrive = () => {}
  const reported = editor.type({ offset: 1, deleted: 0, inserted: 'LOCAL' }, new Promise(resolve => { arrive = resolve }))
  doc.getText('file').insert(2, 'REMOTE')
  sync.refresh('file')
  await settle()
  assert.equal(editor.text, 'aLOCALbc')
  arrive(); await reported; await settle()
  assert.equal(editor.text, 'aLOCALbREMOTEc')
  assert.equal(doc.getText('file').toString(), editor.text)
  assert.equal(sync.isSynced('file', editor.version), true)
  doc.destroy()
})

test('an editor with an older text shows the project, and keeps what was typed before', async () => {
  const doc = docWith('new line\nold text')
  const { editor } = open(doc, 'old text')
  // Typed before the correction arrives.
  await editor.type({ offset: 8, deleted: 0, inserted: '!' })
  await settle(); await settle()
  assert.equal(editor.text, 'new line\nold text!')
  assert.equal(doc.getText('file').toString(), editor.text)
  doc.destroy()
})

test('files that are not shared stay local', async () => {
  const doc = docWith('')
  const { editor } = open(doc, 'mine', () => false)
  await editor.type({ offset: 4, deleted: 0, inserted: '!' })
  await settle()
  assert.equal(editor.text, 'mine!')
  assert.equal(doc.getText('file').length, 0)
  doc.destroy()
})

test('positions follow the text the editor shows', async () => {
  const doc = docWith('one\ntwo')
  const { editor, sync } = open(doc)
  await settle()
  const position = sync.relativePosition('file', 1, 1)!
  assert.deepEqual(sync.position('file', position), [1, 1])
  doc.getText('file').insert(0, 'zero\n')
  assert.deepEqual(sync.position('file', position), [1, 1], 'the editor does not show the new line yet')
  sync.refresh('file')
  await settle()
  assert.equal(editor.text, 'zero\none\ntwo')
  assert.deepEqual(sync.position('file', position), [2, 1])
  doc.destroy()
})

test('replacing the project after a reconnect replaces the text', async () => {
  const doc = docWith('before'), next = docWith('after')
  const { editor, sync } = open(doc)
  await settle()
  sync.attach(undefined)
  await editor.type({ offset: 6, deleted: 0, inserted: ' lost' })
  assert.equal(doc.getText('file').toString(), 'before')
  sync.attach(next, () => true)
  await settle()
  assert.equal(editor.text, 'after')
  doc.destroy(); next.destroy()
})

test('random concurrent edits with random delays converge in all editors', async () => {
  // A small deterministic generator, so that a failure can be repeated.
  let seed = 7
  const random = (limit: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % limit }
  for (let round = 0; round < 25; round++) {
    const docs = [docWith('')]; docs[0].getText('file').insert(0, 'first line\nsecond 😀 line\n')
    const second = new Y.Doc(); Y.applyUpdate(second, Y.encodeStateAsUpdate(docs[0])); docs.push(second)
    const peers = docs.map(doc => open(doc))
    const errors = peers.map(peer => peer.errors)
    peers.forEach(({ editor }) => { editor.delay = async () => { for (let i = random(4); i > 0; i--) await settle() } })
    docs.forEach((doc, index) => doc.on('update', async (update, origin) => {
      if (origin !== localOrigin) return
      for (let i = random(3); i > 0; i--) await settle()
      Y.applyUpdate(docs[1 - index], update, 'remote')
      peers[1 - index].sync.refresh('file')
    }))
    const reports = peers.map(() => Promise.resolve())
    for (let step = 0; step < 40; step++) {
      const index = random(2), { editor } = peers[index]
      const offset = random(editor.text.length + 1), deleted = Math.min(random(4), editor.text.length - offset)
      // Reports of one editor arrive in order.
      const arrived = reports[index].then(async () => { for (let i = random(3); i > 0; i--) await settle() })
      reports[index] = editor.type({ offset, deleted, inserted: ['x', 'yy', '\n', ''][random(4)] }, arrived)
      if (random(3) === 0) await settle()
    }
    await Promise.all(reports)
    for (let i = 0; i < 60; i++) await settle()
    assert.deepEqual(errors, [[], []])
    assert.equal(peers[0].editor.text, docs[0].getText('file').toString(), `editor and document, round ${round}`)
    assert.equal(peers[1].editor.text, docs[1].getText('file').toString(), `editor and document, round ${round}`)
    assert.equal(docs[0].getText('file').toString(), docs[1].getText('file').toString(), `documents, round ${round}`)
    docs.forEach(doc => doc.destroy())
  }
})
