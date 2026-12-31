import { expect, test, type Page } from '@playwright/test'
import { converged, focus, grant, group, joined, joins, logOf, nativeState, openFile, texts, type } from './workbench.ts'
const tab = (page: Page, name: string) => page.getByRole('tab').filter({ hasText: name })
const treeItem = (page: Page, name: string) => page.getByRole('treeitem', { name, exact: true })
async function createFile(page: Page, name: string) {
  const explorer = page.locator('.Explorer')
  const { height } = (await explorer.boundingBox())!
  await explorer.click({ button: 'right', position: { x: 60, y: height - 40 } })
  await page.getByRole('menuitem', { name: 'New File' }).click()
  await expect(explorer.locator('input')).toBeFocused()
  await page.keyboard.type(name)
  await page.keyboard.press('Enter')
  await expect(tab(page, name)).toBeVisible()
  await expect.poll(async () => (await nativeState(page)).file).toBe(name)
}
// A rejected operation reconnects, which would close the tab of the new file.
async function expectStillOpen(page: Page, name: string, before: number) {
  await page.waitForTimeout(2500)
  await expect(tab(page, name)).toBeVisible()
  expect((await nativeState(page)).file).toBe(name)
  expect(await joins(page)).toBe(before)
  expect(await logOf(page)).not.toContain('Server rejected operation')
}
test('a new HTML file stays open when pressing shift and is shared with everyone', async ({ browser }) => {
  const p = await group(browser, ['Guest']), { host, guests: { Guest: guest } } = p
  try {
    const before = await joins(host)
    await createFile(host, 'index.html')
    await focus(host)
    await host.keyboard.press('Shift')
    await expectStillOpen(host, 'index.html', before)
    await expect(treeItem(guest, 'index.html')).toBeVisible()
    await openFile(guest, 'index.html')
    await type(host, '<h1>Host</h1>')
    await converged([host, guest], ['<h1>Host</h1>'])
    await type(guest, '<p>Guest</p>')
    expect(await converged([host, guest], ['<h1>Host</h1>', '<p>Guest</p>'])).toHaveProperty(['index.html'])
    // The first HTML file of the project can be previewed together.
    await host.locator('[name="toggle-preview"]').first().click()
    for (const page of p.all) await expect(page.locator('.Preview:visible h1')).toHaveText('Host')
    await host.reload(); await joined(host)
    await expect(treeItem(host, 'index.html')).toBeVisible()
    expect((await texts(host))['index.html']).toBe('<h1>Host</h1><p>Guest</p>')
  } finally { await p.close() }
})
test('a new file of a reader stays local until the host grants write access', async ({ browser }) => {
  const p = await group(browser, ['Guest'], { writers: [] }), { host, guests: { Guest: guest } } = p
  try {
    const before = await joins(guest)
    await createFile(guest, 'index.html')
    await focus(guest)
    await guest.keyboard.press('Shift')
    await expectStillOpen(guest, 'index.html', before)
    await expect(treeItem(host, 'index.html')).toBeHidden()
    await grant(host, guest)
    await expect(treeItem(host, 'index.html')).toBeVisible()
    await type(guest, '<h1>Guest</h1>')
    await expect.poll(async () => (await texts(host))['index.html']).toBe('<h1>Guest</h1>')
  } finally { await p.close() }
})
test('a new file that cannot be shared keeps its local text while others edit', async ({ browser }) => {
  const p = await group(browser, ['Guest']), { host, guests: { Guest: guest } } = p
  try {
    const before = await joins(host)
    await createFile(host, 'größe.html')
    await type(host, '<h1>Local</h1>')
    await expect.poll(async () => (await nativeState(host)).text).toBe('<h1>Local</h1>')
    await type(guest, 'From guest')
    await expect.poll(async () => (await texts(host))['README.md']).toContain('From guest')
    await expectStillOpen(host, 'größe.html', before)
    expect((await nativeState(host)).text).toBe('<h1>Local</h1>')
    expect(await logOf(host)).toContain('File is not shared')
    expect(Object.keys(await texts(guest)).sort()).toEqual(['README.md', 'src/main.js'])
  } finally { await p.close() }
})
