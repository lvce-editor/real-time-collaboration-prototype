import { expect, test } from '@playwright/test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from './network.ts'
import { append, converged, createFile, editor, joined, openFile, texts, treeItem, type } from './workbench.ts'

test('the dev project lives in a folder and survives a server restart', async ({ browser }) => {
  test.setTimeout(60_000)
  const folder = await mkdtemp(join(tmpdir(), 'collaboration-folder-'))
  const onDisk = (file: string) => readFile(join(folder, file), 'utf8').catch(() => undefined)
  await writeFile(join(folder, 'index.html'), '<h1>Disk</h1>\n')
  const args = ['--dev', `--folder=${folder}`]
  let server = await startServer(undefined, args)
  const context = await browser.newContext()
  try {
    const host = await context.newPage(), guest = await context.newPage()
    await host.goto(server.url); await joined(host)
    await guest.goto(server.url); await joined(guest)
    await expect(treeItem(host, 'index.html')).toBeVisible()
    await expect(treeItem(host, 'README.md')).toBeHidden()
    await expect(editor(host)).toContainText('<h1>Disk</h1>')

    await append(host, '<p>Browser</p>')
    await expect(editor(guest)).toContainText('<p>Browser</p>')
    await expect.poll(() => onDisk('index.html')).toBe('<h1>Disk</h1>\n<p>Browser</p>')

    await createFile(host, 'style.css')
    await type(host, 'h1 { color: red }')
    await expect(treeItem(guest, 'style.css')).toBeVisible()
    await expect.poll(() => onDisk('style.css')).toBe('h1 { color: red }')

    // Another program changes the folder.
    await writeFile(join(folder, 'notes.txt'), 'From disk')
    for (const page of [host, guest]) await expect(treeItem(page, 'notes.txt')).toBeVisible()
    await openFile(guest, 'notes.txt')
    await expect(editor(guest)).toContainText('From disk')
    await writeFile(join(folder, 'notes.txt'), 'Changed on disk')
    await expect(editor(guest)).toContainText('Changed on disk')
    const before = await converged([host, guest])

    await server.stop()
    server = await startServer(server.port, args)
    await host.reload(); await joined(host)
    expect(await texts(host)).toEqual(before)
    await openFile(host, 'style.css')
    await expect(editor(host)).toContainText('h1 { color: red }')
  } finally {
    await context.close(); await server.stop()
    await rm(folder, { recursive: true, force: true })
  }
})
