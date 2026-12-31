import { test, expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { action, append, editor, grant, joined, openFile, snapshot } from './workbench.ts'

const names = ['index.html', 'style.css', 'game.js']
const readProject = async () => Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(new URL(`../../../examples/tic-tac-toe/${name}`, import.meta.url), 'utf8')])))
const view = (page: Page) => page.locator('.Preview:visible')
const cell = (page: Page, index: number) => view(page).locator('.cell').nth(index)
const board = (page: Page) => view(page).locator('.cell').allTextContents()
const toggle = (page: Page) => page.locator('[name="toggle-preview"]').first().click()
const expectBoard = async (pages: Page[], marks: string) => {
  for (const page of pages) await expect.poll(async () => (await board(page)).map(mark => mark || '.').join('')).toBe(marks)
}
const expectStatus = async (pages: Page[], text: string) => {
  for (const page of pages) await expect(view(page).locator('.status')).toHaveText(text)
}
async function replaceAll(page: Page, text: string) {
  await editor(page).locator('textarea').focus()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText(text)
}
async function game(browser: any, files?: Record<string, string>) {
  const hc = await browser.newContext(), gc = await browser.newContext()
  const host: Page = await hc.newPage(), guest: Page = await gc.newPage()
  await host.goto('/'); await action(host, 'Host project', { name: 'Host', files: files ?? await readProject() }); await joined(host)
  const { invitation } = await snapshot(host)
  await guest.goto(invitation); await action(guest, 'Join project', { name: 'Guest' }); await joined(guest)
  return { host, guest, hc, gc, invitation, close: async () => { await gc.close(); await hc.close() } }
}

test('opening the HTML preview opens it for the invited user and both play on one board', async ({ browser }) => {
  const p = await game(browser), pages = [p.host, p.guest]
  try {
    await toggle(p.host)
    await expectStatus(pages, 'X to move')
    for (const page of pages) {
      const previewBox = (await view(page).boundingBox())!, editorBox = (await editor(page).boundingBox())!
      expect(previewBox.x).toBeGreaterThanOrEqual(editorBox.x + editorBox.width)
    }
    await cell(p.host, 0).click(); await expectBoard(pages, 'X........'); await expectStatus(pages, 'O to move')
    await cell(p.guest, 4).click(); await expectBoard(pages, 'X...O....'); await expectStatus(pages, 'X to move')
    // An occupied cell stays unchanged, also when the guest clicks it.
    await cell(p.guest, 0).click(); await cell(p.host, 1).click(); await expectBoard(pages, 'XX..O....')
    await cell(p.guest, 8).click(); await expectBoard(pages, 'XX..O...O')
    await cell(p.host, 2).click(); await expectBoard(pages, 'XXX.O...O'); await expectStatus(pages, 'X wins')
    await view(p.guest).locator('.reset').click(); await expectBoard(pages, '.........'); await expectStatus(pages, 'X to move')
    // The invited user is still a reader: playing needs no write access.
    expect((await snapshot(p.guest)).self.role).toBe('reader')
  } finally { await p.close() }
})
test('page scripts run only for the host', async ({ browser }) => {
  const files = { 'index.html': '<html><body><img src="x" onerror="globalThis.leaked = 1"><p class="runs"></p><button class="count" onclick="count()">0</button><script>fetch("/favicon.ico?script-ran"); document.querySelector(".runs").textContent = "ran"; let n = 0; function count() { document.querySelector(".count").textContent = String(++n) }</script></body></html>' }
  const p = await game(browser, files)
  try {
    const requests = { host: 0, guest: 0 }
    for (const name of ['host', 'guest'] as const) p[name === 'host' ? 'hc' : 'gc'].on('request', (request: any) => { if (request.url().includes('script-ran')) requests[name]++ })
    await toggle(p.host)
    await expect(view(p.guest).locator('.runs')).toHaveText('ran')
    await view(p.guest).locator('.count').click()
    await expect(view(p.host).locator('.count')).toHaveText('1'); await expect(view(p.guest).locator('.count')).toHaveText('1')
    expect(requests).toEqual({ host: 1, guest: 0 })
    expect(p.host.workers().some((worker: any) => worker.url().includes('preview-sandbox-worker'))).toBe(true)
    expect(await p.guest.evaluate(() => (globalThis as any).leaked)).toBeUndefined()
    expect(await view(p.guest).locator('script, [onclick], [onerror]').count()).toBe(0)
  } finally { await p.close() }
})
for (const author of ['host', 'guest'] as const) {
  test(`HTML, JavaScript and CSS edits of the ${author} update both previews`, async ({ browser }) => {
    const p = await game(browser), pages = [p.host, p.guest], page = p[author], files = await readProject()
    try {
      if (author === 'guest') await grant(p.host, p.guest)
      await toggle(p.host); await expectStatus(pages, 'X to move')
      await cell(p.host, 0).click(); await expectBoard(pages, 'X........')
      // The other participant never opens these files.
      await openFile(page, 'style.css')
      await append(page, '\n.title { color: rgb(1, 2, 3); }\n')
      for (const each of pages) await expect(view(each).locator('.title')).toHaveCSS('color', 'rgb(1, 2, 3)')
      await expectBoard(pages, 'X........')
      await cell(p.guest, 1).click(); await expectBoard(pages, 'XO.......')
      for (const each of pages) await expect(view(each).locator('.title')).toHaveCSS('color', 'rgb(1, 2, 3)')
      await openFile(page, 'game.js')
      await replaceAll(page, files['game.js'].replaceAll(' to move', ' is next'))
      await expectStatus(pages, 'X is next'); await expectBoard(pages, '.........')
      await openFile(page, 'index.html')
      await replaceAll(page, files['index.html'].replace('>Tic-tac-toe</h1>', '>Shared game</h1>'))
      for (const each of pages) {
        await expect(view(each).locator('.title')).toHaveText('Shared game')
        await expect(view(each).locator('.title')).toHaveCSS('color', 'rgb(1, 2, 3)')
      }
      await expectStatus(pages, 'X is next')
      await cell(p.guest, 8).click(); await expectBoard(pages, '........X')
      const other = author === 'host' ? p.guest : p.host
      expect((await snapshot(other)).texts).toEqual((await snapshot(page)).texts)
    } finally { await p.close() }
  })
}
test('late and reconnecting participants see the current board', async ({ browser }) => {
  test.setTimeout(60_000)
  const p = await game(browser), context = await browser.newContext()
  try {
    await toggle(p.host); await expectStatus([p.guest], 'X to move')
    await cell(p.host, 0).click(); await cell(p.guest, 4).click(); await expectBoard([p.host, p.guest], 'X...O....')
    const late = await context.newPage(); await late.goto(p.invitation); await action(late, 'Join project', { name: 'Late' }); await joined(late)
    await expectBoard([late], 'X...O....')
    await p.guest.reload(); await joined(p.guest); await expectBoard([p.guest], 'X...O....')
    await expect(view(p.guest)).toHaveCount(1)
    await cell(p.guest, 8).click(); await cell(late, 2).click()
    await expectBoard([p.host, p.guest, late], 'X.O.O...X')
    // The host's page keeps running while its connection is interrupted.
    await p.hc.setOffline(true); await expect(p.host.locator('body')).toHaveAttribute('data-collaboration-connected', 'false', { timeout: 10_000 })
    await cell(p.host, 1).click(); await expectBoard([p.host], 'XXO.O...X'); await expectBoard([p.guest], 'X.O.O...X')
    await p.hc.setOffline(false); await joined(p.host)
    await expectBoard([p.guest, late], 'XXO.O...X')
    await cell(p.guest, 6).click(); await expectBoard([p.host, p.guest, late], 'XXO.O.O.X'); await expectStatus([p.host, p.guest, late], 'O wins')
  } finally { await context.close(); await p.close() }
})
test('closing the preview or the session leaves no stale preview', async ({ browser }) => {
  test.setTimeout(60_000)
  const p = await game(browser)
  try {
    await toggle(p.host); await expectStatus([p.guest], 'X to move')
    await p.host.locator('.PreviewCloseButton').click()
    await expect(view(p.guest)).toHaveCount(0)
    await action(p.host, 'Open HTML preview'); await expectStatus([p.host, p.guest], 'X to move')
    // A guest may close the preview; later moves do not force it open again.
    await p.guest.locator('.PreviewCloseButton').click(); await expect(view(p.guest)).toHaveCount(0)
    await cell(p.host, 0).click(); await expect.poll(async () => JSON.stringify((await snapshot(p.guest)).preview.mirror?.dom)).toContain('O to move')
    await expect(view(p.guest)).toHaveCount(0)
    await toggle(p.guest); await expectBoard([p.guest], 'X........')
    // The host's reload restarts the page and shares it again; nothing is restored without a session.
    await p.host.reload(); await joined(p.host); await expectStatus([p.host, p.guest], 'X to move'); await expect(view(p.host)).toHaveCount(1)
    await action(p.host, 'Leave')
    await expect(view(p.host)).toHaveCount(0); await expect(view(p.guest)).toHaveCount(0)
    expect((await snapshot(p.host)).preview).toEqual({ mode: '' })
    expect((await snapshot(p.guest)).preview).toEqual({ mode: 'guest' })
    await p.host.reload(); await action(p.host, 'Log verbosity', { level: 'info' })
    await expect(p.host.getByRole('tab', { name: 'Explorer', exact: true })).toBeVisible(); await expect(p.host.locator('.Preview')).toHaveCount(0)
  } finally { await p.close() }
})
test('a writer can ask the host to open the preview without interrupting typing', async ({ browser }) => {
  const p = await game(browser)
  try {
    await toggle(p.guest); await expect(view(p.guest)).toContainText('Waiting for the host to open this preview.')
    await expect(view(p.host)).toHaveCount(0)
    await p.guest.locator('.PreviewCloseButton').click(); await expect(view(p.guest)).toHaveCount(0)
    await grant(p.host, p.guest)
    await editor(p.host).locator('textarea').focus()
    await toggle(p.guest)
    await expectStatus([p.host, p.guest], 'X to move')
    await p.host.keyboard.press('ControlOrMeta+End'); await p.host.keyboard.insertText('<!-- still typing -->')
    await expect.poll(async () => (await snapshot(p.guest)).texts['index.html']).toContain('<!-- still typing -->')
  } finally { await p.close() }
})
test('opening another HTML file shares that file instead', async ({ browser }) => {
  const page = (text: string) => `<html><body><p class="page">${text}</p><script>document.querySelector('.page').textContent += ' ran'</script></body></html>`
  const p = await game(browser, { 'index.html': page('first'), 'second.html': page('second') })
  try {
    await action(p.host, 'Open HTML preview', { file: 'index.html' }); await expect(view(p.guest).locator('.page')).toHaveText('first ran')
    await action(p.host, 'Open HTML preview', { file: 'second.html' })
    for (const each of [p.host, p.guest]) await expect(view(each).locator('.page')).toHaveText('second ran')
    await p.host.locator('.PreviewCloseButton').click(); await expect(view(p.guest)).toHaveCount(0)
    await action(p.host, 'Open HTML preview', { file: 'index.html' })
    for (const each of [p.host, p.guest]) await expect(view(each).locator('.page')).toHaveText('first ran')
  } finally { await p.close() }
})
