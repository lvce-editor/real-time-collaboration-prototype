import { expect, type Browser, type Page } from '@playwright/test'
export const snapshot = (page: Page) => page.evaluate(() => (globalThis as any).lvceCollaboration.snapshot())
export async function ready(page: Page) {
  await page.waitForFunction(() => !!(globalThis as any).lvceCollaboration)
}
export async function action(page: Page, id: string, args = {}) {
  await ready(page)
  await page.evaluate(({ id, args }) => (globalThis as any).lvceCollaboration.action(id, args), { id, args })
}
export const editor = (page: Page) => page.locator('.Editor:visible')
export async function joined(page: Page) {
  await ready(page)
  // Starting several workbenches at once can take longer than the default timeout.
  await expect.poll(async () => (await snapshot(page)).connected, { timeout: 15_000 }).toBe(true)
  await expect(editor(page).locator('textarea')).toBeVisible()
  await expect(page.locator('body')).toHaveAttribute('data-collaboration-connected', 'true')
  await expect.poll(async () => (await snapshot(page)).log).toContain('Joined collaboration')
}
export async function append(page: Page, text: string) {
  await editor(page).locator('textarea').focus()
  await expect(editor(page).locator('textarea')).toBeFocused()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.insertText(text)
  await expect.poll(async () => Object.values((await snapshot(page)).texts).some(value => String(value).includes(text))).toBe(true)
}
export async function openFile(page: Page, file: string) {
  await page.evaluate(async file => {
    const url = '/6803dac/packages/renderer-process/dist/rendererProcessMain.js'
    const runtime = await import(url)
    await runtime.executeCommand('Main.openUri', `memfs:///collaboration/${file}`)
  }, file)
  await expect(page.getByRole('tab').filter({ hasText: file.split('/').at(-1)! }).first()).toBeVisible()
  await expect(editor(page).locator('textarea')).toBeVisible()
}
export async function pair(browser: any) {
  return pairAcross(browser, browser)
}
export async function pairAcross(hostBrowser: any, guestBrowser: any) {
  const hc = await hostBrowser.newContext(), gc = await guestBrowser.newContext()
  const host = await hc.newPage(), guest = await gc.newPage()
  await host.goto('/'); await action(host, 'Host project', { name: 'Host' }); await joined(host)
  const invitation = (await snapshot(host)).invitation
  await guest.goto(invitation); await action(guest, 'Join project', { name: 'Guest' }); await joined(guest)
  return { host, guest, hc, gc, invitation, close: async () => { await gc.close(); await hc.close() } }
}
export async function grant(host: Page, guest: Page) {
  await action(guest, 'Request write access')
  const id = (await snapshot(guest)).self.id
  await expect.poll(async () => (await snapshot(host)).members.find((m: any) => m.id === id)?.requested).toBe(true)
  await action(host, 'Permission', { id, role: 'writer' })
  await expect(guest.locator('body')).toHaveAttribute('data-collaboration-readonly', 'false')
}
export async function revoke(host: Page, guest: Page) {
  await action(host, 'Permission', { id: (await snapshot(guest)).self.id, role: 'reader' })
}
export const documentText = (page: Page) => editor(page).locator('.EditorRow').evaluateAll(rows => rows.map(row => row.textContent).join('\n'))
export const texts = async (page: Page): Promise<Record<string, string>> => (await snapshot(page)).texts
export const logOf = async (page: Page): Promise<string> => (await snapshot(page)).log
// State of the visible native editor, including rows that are not rendered.
export async function nativeState(page: Page): Promise<{ file: string; text: string; caret: [number, number] }> {
  const uid = await page.evaluate(() => Number(document.querySelector<HTMLElement>('.Editor[data-uid]')!.dataset.uid))
  // Only extensions can ask the editor worker.
  const documents: any[] = await collaborationWorker(page).evaluate(() => (globalThis as any).collaborationSession.workbench.execute('TextDocument.getOpen'))
  const { uri, text, editors } = documents.find(document => document.editors.some((editor: any) => editor.uid === uid))
  const { selections } = editors.find((editor: any) => editor.uid === uid)
  return { file: uri.slice('memfs:///collaboration/'.length), text, caret: [selections[2], selections[3]] }
}
export const occurrences = (text: string, part: string): number => text.split(part).length - 1
// Every replica and every visible native editor holds the same project, nothing
// is left to acknowledge, and each contribution exists exactly once.
export async function converged(pages: Page[], contributions: string[] = []): Promise<Record<string, string>> {
  await expect(async () => {
    const states = await Promise.all(pages.map(snapshot))
    for (const state of states) {
      expect(state.connected).toBe(true)
      expect(state.pending).toBe(0)
      expect(state.texts).toEqual(states[0].texts)
    }
    const project = Object.values(states[0].texts).join('\0')
    for (const contribution of contributions) expect(occurrences(project, contribution), contribution).toBe(1)
    for (const native of await Promise.all(pages.map(nativeState))) expect(native.text).toBe(states[0].texts[native.file])
  }).toPass({ timeout: 15_000 })
  return texts(pages[0])
}
// "Joined collaboration" is logged once per completed (re)connection, so a
// reconnect is only proven by a higher count than before the interruption.
export const joins = async (page: Page): Promise<number> => occurrences(await logOf(page), 'Joined collaboration')
export async function rejoined(page: Page, before: number) {
  await expect.poll(() => joins(page), { timeout: 15_000 }).toBeGreaterThan(before)
  await joined(page)
}
export const paused = (page: Page, timeout = 10_000) => Promise.all([
  expect(page.locator('body')).toHaveAttribute('data-collaboration-connected', 'false', { timeout }),
  expect(page.locator('body')).toHaveAttribute('data-collaboration-readonly', 'true', { timeout }),
])
export async function memberOf(page: Page, name: string): Promise<any> {
  return (await snapshot(page)).members.find((m: any) => m.name === name)
}
export async function focus(page: Page) {
  await editor(page).locator('textarea').focus()
  await expect(editor(page).locator('textarea')).toBeFocused()
}
// Does not wait for the text, so that several users can type at the same time.
export async function type(page: Page, text: string, at: 'Home' | 'End' = 'End') {
  await focus(page)
  await page.keyboard.press(`ControlOrMeta+${at}`)
  await page.keyboard.insertText(text)
}
export async function host(browser: Browser, { files, url = '/' }: { files?: Record<string, string>; url?: string } = {}) {
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.goto(url); await action(page, 'Host project', { name: 'Host', files }); await joined(page)
  return { context, page, invitation: (await snapshot(page)).invitation as string }
}
export async function join(browser: Browser, invitation: string, name: string) {
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.goto(invitation); await action(page, 'Join project', { name }); await joined(page)
  return page
}
// A host and any number of guests in separate browser contexts. Guests join at
// the same time; `origins` routes a participant through another address, such as
// a fault-injecting proxy.
export async function group(browser: Browser, names: string[], { files, writers = names, origins = {} }: { files?: Record<string, string>; writers?: string[]; origins?: Record<string, string> } = {}) {
  const owner = await host(browser, { files, url: origins.Host })
  const id = new URL(owner.invitation).hash
  const guests: Record<string, Page> = {}
  const close = async () => { await Promise.all([owner.context, ...Object.values(guests).map(page => page.context())].map(context => context.close())) }
  try {
    await Promise.all(names.map(async name => { guests[name] = await join(browser, `${origins[name] ?? ''}/${id}`, name) }))
    for (const name of writers) await grant(owner.page, guests[name])
  } catch (error) { await close(); throw error }
  return { host: owner.page, guests, all: [owner.page, ...names.map(name => guests[name])], id, close }
}
export const tab = (page: Page, name: string) => page.getByRole('tab').filter({ hasText: name })
export const treeItem = (page: Page, name: string) => page.getByRole('treeitem', { name, exact: true })
export async function createFile(page: Page, name: string) {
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
// The worker of the collaboration extension. Its session can send what the interface never would.
export const collaborationWorker = (page: Page) => page.workers().find(worker => worker.url().endsWith('/collaborationMain.js'))!
