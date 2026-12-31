import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as Y from 'yjs'
import { ProjectFolder } from '../src/project-folder.ts'
import type { CreateOptions } from '../src/session-server.ts'
import { client, fixture } from './helpers.ts'

const until = async (check: () => unknown, message: string, state: () => unknown = () => '') => {
  const deadline = Date.now() + 10_000
  while (!await check()) {
    if (Date.now() > deadline) assert.fail(`Timeout: ${message} ${JSON.stringify(await state())}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}
// A new session syncs at once, which could save an edit before the test expects it.
const firstSync = () => new Promise(resolve => setTimeout(resolve, 500))
const temporaryFolder = async (t: TestContext, files: Record<string, string | Buffer> = {}) => {
  const base = await mkdtemp(join(tmpdir(), 'collaboration-folder-'))
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5 }))
  const path = join(base, 'project')
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(path, file)), { recursive: true })
    await writeFile(join(path, file), content)
  }
  return { path, base, read: (file: string) => readFile(join(path, file), 'utf8').catch(() => undefined) }
}
const serve = async (t: TestContext, path: string, options: CreateOptions = {}) => {
  const log: string[] = []
  const f = await fixture({ development: true, folder: new ProjectFolder(path, message => log.push(message)), ...options })
  let closed = false
  const close = async () => { if (!closed) { closed = true; await f.close() } }
  t.after(close)
  const request = () => fetch(f.url + '/api/dev', { method: 'POST', body: '{}' })
  const join = async () => {
    const response = await request()
    assert.equal(response.status, 200)
    const socket = await client(f.url, await response.json())
    const doc = new Y.Doc()
    t.after(() => doc.destroy())
    const snapshot = await socket.wait('snapshot')
    Y.applyUpdate(doc, Buffer.from(snapshot.update, 'base64'))
    const edit = (file: string, change: (text: Y.Text) => void) => {
      const before = Y.encodeStateVector(doc)
      change(doc.getText(file))
      socket.send({ type: 'update', update: Buffer.from(Y.encodeStateAsUpdate(doc, before)).toString('base64'), sequence: 1 })
      return socket.wait('ack')
    }
    return { ...socket, snapshot, doc, edit }
  }
  const session = () => [...f.sessions.values()][0]
  return { ...f, close, log, request, join, session, text: (file: string) => session().doc.getText(file).toString() }
}

test('a missing folder receives the sample files', async t => {
  const folder = await temporaryFolder(t)
  const f = await serve(t, folder.path)
  assert.deepEqual((await f.join()).snapshot.files, ['README.md', 'src/main.js'])
  assert.match(await folder.read('README.md'), /Shared project/)
  assert.match(await folder.read('src/main.js'), /Hello/)
})
test('existing content is loaded and never replaced by the sample files', async t => {
  const folder = await temporaryFolder(t, { 'index.html': '<h1>Mine</h1>' })
  const f = await serve(t, folder.path)
  assert.deepEqual((await f.join()).snapshot.files, ['index.html'])
  await f.close()
  assert.deepEqual(await readdir(folder.path), ['index.html'])
  assert.equal(await folder.read('index.html'), '<h1>Mine</h1>')
})
test('first participants arriving together share one session', async t => {
  const folder = await temporaryFolder(t, { 'a.txt': 'a' })
  const f = await serve(t, folder.path)
  const results = await Promise.all(Array.from({ length: 10 }, async () => (await f.request()).json()))
  assert.equal(new Set(results.map(x => x.session)).size, 1)
  assert.equal([...f.session().members.values()].filter(x => x.role === 'host').length, 1)
})
test('edits and created files reach the folder and survive a restart', async t => {
  const folder = await temporaryFolder(t, { 'a.txt': 'a' })
  const first = await serve(t, folder.path)
  const host = await first.join()
  await host.edit('a.txt', text => text.insert(1, 'b'))
  await until(async () => await folder.read('a.txt') === 'ab', 'edit is written')
  host.send({ type: 'create-file', file: 'src/new/index.html' })
  await until(async () => await folder.read('src/new/index.html') === '', 'empty file is created')
  // Not yet written when the server closes.
  await host.edit('src/new/index.html', text => text.insert(0, '<h1>New</h1>'))
  await first.close()
  assert.equal(await folder.read('src/new/index.html'), '<h1>New</h1>')
  assert.deepEqual((await readdir(folder.path)).sort(), ['a.txt', 'src'])
  const second = await serve(t, folder.path)
  assert.deepEqual((await second.join()).snapshot.files, ['a.txt', 'src/new/index.html'])
  assert.equal(second.text('a.txt'), 'ab')
})
test('an expired session is saved and the next one reads the folder again', async t => {
  const folder = await temporaryFolder(t, { 'a.txt': 'a' })
  const f = await serve(t, folder.path, { idleMs: 50 })
  const host = await f.join()
  await host.edit('a.txt', text => text.insert(1, 'b'))
  host.socket.close()
  await until(() => f.sessions.size === 0, 'session expires')
  const next = await f.join()
  assert.equal(next.snapshot.self.role, 'host')
  assert.equal(f.text('a.txt'), 'ab')
})
test('changes, new files and new folders on disk reach participants', async t => {
  const folder = await temporaryFolder(t, { 'a.txt': 'one\ntwo\n' })
  const f = await serve(t, folder.path)
  const host = await f.join()
  await writeFile(join(folder.path, 'a.txt'), 'one\n2\n')
  Y.applyUpdate(host.doc, Buffer.from((await host.wait('update', 10_000)).update, 'base64'))
  assert.equal(host.doc.getText('a.txt').toString(), 'one\n2\n')
  await mkdir(join(folder.path, 'sub'))
  await writeFile(join(folder.path, 'sub/b.txt'), 'b')
  assert.equal((await host.wait('file', 10_000)).file, 'sub/b.txt')
  await until(() => f.text('sub/b.txt') === 'b', 'new file is loaded')
  await writeFile(join(folder.path, 'sub/b.txt'), 'bc')
  await until(() => f.text('sub/b.txt') === 'bc', 'new folder is watched')
})
test('changes on disk are noticed when the system cannot watch the folder', async t => {
  t.mock.method(fs, 'watch', () => { throw new Error('EMFILE: too many open files') })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const folder = await temporaryFolder(t, { 'a.txt': 'a' })
  const f = await serve(t, folder.path)
  await f.join()
  await until(() => f.log.some(message => message.includes('EMFILE')), 'failure is reported')
  for (const text of ['b', 'c']) {
    await writeFile(join(folder.path, 'a.txt'), text)
    await until(() => f.text('a.txt') === text, 'change is noticed')
  }
})
test('a change on disk merges with an edit that is not saved yet', async t => {
  const folder = await temporaryFolder(t, { 'a.txt': 'one\ntwo\n' })
  const f = await serve(t, folder.path)
  const host = await f.join()
  await firstSync()
  const content = await folder.read('a.txt')
  await Promise.all([
    writeFile(join(folder.path, 'a.txt'), content + 'disk\n'),
    host.edit('a.txt', text => text.insert(0, 'browser\n')),
  ])
  const merged = 'browser\none\ntwo\ndisk\n'
  await until(async () => f.text('a.txt') === merged && await folder.read('a.txt') === merged, 'both changes are kept', async () => [f.text('a.txt'), await folder.read('a.txt'), f.log])
})
test('a file that another program is still writing is left alone', async t => {
  const folder = await temporaryFolder(t, { 'a.txt': 'one\ntwo\n' })
  const f = await serve(t, folder.path)
  const host = await f.join()
  await firstSync()
  await host.edit('a.txt', text => text.insert(0, 'browser\n'))
  // Opening truncates the file, and the pending edit is due before the content arrives.
  await new Promise(resolve => setTimeout(resolve, 120))
  const content = await folder.read('a.txt')
  const file = await open(join(folder.path, 'a.txt'), 'w')
  await new Promise(resolve => setTimeout(resolve, 100))
  await file.writeFile(content + 'disk\n')
  await file.close()
  const merged = 'browser\none\ntwo\ndisk\n'
  await until(async () => f.text('a.txt') === merged && await folder.read('a.txt') === merged, 'both changes are kept', async () => [f.text('a.txt'), await folder.read('a.txt'), f.log])
})
test('a deleted file returns only after an edit', async t => {
  const folder = await temporaryFolder(t, { 'a.txt': 'a', 'b.txt': 'b' })
  const f = await serve(t, folder.path)
  const host = await f.join()
  await rm(join(folder.path, 'a.txt'))
  await host.edit('b.txt', text => text.insert(1, '2'))
  await until(async () => await folder.read('b.txt') === 'b2', 'other file is written')
  assert.equal(await folder.read('a.txt'), undefined)
  await host.edit('a.txt', text => text.insert(1, '2'))
  await until(async () => await folder.read('a.txt') === 'a2', 'edited file is written')
})
test('line endings, byte order mark and mode are kept', async t => {
  const folder = await temporaryFolder(t, { 'a.txt': '\ufeffone\r\ntwo\r\n', 'untouched.txt': 'x\r\ny\n' })
  await chmod(join(folder.path, 'a.txt'), 0o755)
  const { mode } = await stat(join(folder.path, 'a.txt'))
  const f = await serve(t, folder.path)
  const host = await f.join()
  await host.edit('a.txt', text => text.insert(text.length, 'three\n'))
  await f.close()
  assert.equal(await folder.read('a.txt'), '\ufeffone\r\ntwo\r\nthree\r\n')
  assert.equal((await stat(join(folder.path, 'a.txt'))).mode, mode)
  assert.equal(await folder.read('untouched.txt'), 'x\r\ny\n')
})
test('binary files, git data and dependencies are neither shared nor overwritten', async t => {
  const binary = Buffer.from([0x89, 0x50, 0, 0xff]), latin1 = Buffer.from([0x66, 0xfc, 0x72])
  const folder = await temporaryFolder(t, { 'a.txt': 'a', 'image.png': binary, 'latin1.txt': latin1, '.git/config': 'secret', 'node_modules/x/index.js': 'x' })
  const f = await serve(t, folder.path)
  const host = await f.join()
  assert.deepEqual(host.snapshot.files, ['a.txt'])
  const names = ['image.png', 'latin1.txt', '.git/config', '.GIT/hooks/pre-commit', '.git./x', 'node_modules/x/index.js']
  for (const file of names) {
    host.send({ type: 'create-file', file })
    await host.edit(file, text => text.insert(0, 'replaced'))
  }
  await host.edit('a.txt', text => text.insert(1, 'b'))
  await f.close()
  assert.equal(await folder.read('a.txt'), 'ab')
  assert.deepEqual(await readFile(join(folder.path, 'image.png')), binary)
  assert.deepEqual(await readFile(join(folder.path, 'latin1.txt')), latin1)
  assert.equal(await folder.read('.git/config'), 'secret')
  assert.deepEqual(await readdir(join(folder.path, '.git')), ['config'])
  assert.equal(await folder.read('node_modules/x/index.js'), 'x')
  assert.deepEqual((await readdir(folder.path)).sort(), ['.git', 'a.txt', 'image.png', 'latin1.txt', 'node_modules'])
  assert.match(f.log.join('\n'), /image\.png: not shared/)
  assert.match(f.log.join('\n'), /\.git\/config: not saved/)
})
test('links and path traversal cannot leave the folder', async t => {
  const folder = await temporaryFolder(t, { 'a.txt': 'a' })
  const outside = join(folder.base, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'secret.txt'), 'secret')
  try {
    await symlink(outside, join(folder.path, 'linked'), 'junction')
    if (process.platform !== 'win32') await symlink(join(outside, 'secret.txt'), join(folder.path, 'secret.txt'))
  } catch (error) { t.skip(String(error)); return }
  const f = await serve(t, folder.path)
  const host = await f.join()
  assert.deepEqual(host.snapshot.files, ['a.txt'])
  for (const file of ['linked/new.txt', 'linked/secret.txt', ...process.platform === 'win32' ? [] : ['secret.txt']]) {
    host.send({ type: 'create-file', file })
    await host.edit(file, text => text.insert(0, 'replaced'))
  }
  host.send({ type: 'create-file', file: '../outside/new.txt' })
  assert.match((await host.wait('error')).message, /Invalid text file/)
  await f.close()
  assert.deepEqual(await readdir(outside), ['secret.txt'])
  assert.equal(await readFile(join(outside, 'secret.txt'), 'utf8'), 'secret')
})
test('a folder above the project limits is rejected without changing it', async t => {
  const many = await temporaryFolder(t, Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`${i}.txt`, ''])))
  const large = await temporaryFolder(t, { 'a.txt': 'a'.repeat(500_001) })
  for (const folder of [many, large]) {
    const f = await serve(t, folder.path)
    const response = await f.request()
    assert.equal(response.status, 400)
    assert.match((await response.json()).error, /Project limit/)
    assert.equal(f.sessions.size, 0)
  }
  assert.equal((await readdir(many.path)).length, 101)
})
test('a change on disk above the project limits is ignored and not overwritten', async t => {
  const folder = await temporaryFolder(t, { 'a.txt': 'a', 'b.txt': 'b' })
  const f = await serve(t, folder.path)
  const host = await f.join()
  const large = 'a'.repeat(500_001)
  await writeFile(join(folder.path, 'a.txt'), large)
  await until(() => f.log.some(message => message.startsWith('a.txt: change on disk ignored')), 'change is reported')
  await host.edit('a.txt', text => text.insert(1, 'b'))
  await f.close()
  assert.equal(await folder.read('a.txt'), large)
})
test('hosted projects stay in memory', async t => {
  const folder = await temporaryFolder(t, { 'a.txt': 'a' })
  const f = await serve(t, folder.path)
  const host = await client(f.url, f.create('Host', { 'a.txt': 'hosted' }))
  await host.wait('snapshot')
  host.send({ type: 'create-file', file: 'hosted.txt' })
  host.send({ type: 'ping' })
  await host.wait('pong')
  await f.close()
  assert.deepEqual(await readdir(folder.path), ['a.txt'])
  assert.equal(await folder.read('a.txt'), 'a')
})
// Windows has no signals: stopping a process there ends it immediately.
test('stopping the dev server saves pending edits', { skip: process.platform === 'win32' }, async t => {
  const folder = await temporaryFolder(t, { 'a.txt': 'a' })
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  probe.close(); await once(probe, 'close')
  const url = `http://127.0.0.1:${port}`
  const server = fileURLToPath(new URL('../../server/src/server.ts', import.meta.url))
  const child = spawn(process.execPath, ['--no-experimental-webstorage', server, '--dev', `--folder=${folder.path}`], { env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' }, stdio: 'ignore' })
  const exited = once(child, 'exit')
  t.after(async () => { child.kill('SIGKILL'); await exited })
  await until(() => fetch(url + '/api/config').then(response => response.ok, () => false), 'server starts')
  const host = await client(url, await (await fetch(url + '/api/dev', { method: 'POST', body: '{}' })).json())
  const { update } = await host.wait('snapshot')
  const doc = new Y.Doc()
  t.after(() => doc.destroy())
  Y.applyUpdate(doc, Buffer.from(update, 'base64'))
  doc.getText('a.txt').insert(1, 'b')
  host.send({ type: 'update', update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64'), sequence: 1 })
  await host.wait('ack')
  child.kill('SIGINT'); child.kill('SIGINT')
  assert.deepEqual(await exited, [0, null])
  assert.equal(await folder.read('a.txt'), 'ab')
})
