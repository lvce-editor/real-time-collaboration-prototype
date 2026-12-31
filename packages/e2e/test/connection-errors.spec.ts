import { test, expect } from '@playwright/test'
import { action, converged, editor, group, host, joined, joins, logOf, paused, ready, rejoined, snapshot, texts, type } from './workbench.ts'
import { faultyNetwork, startServer } from './network.ts'

test.setTimeout(60_000)
const credentials = 'collaboration.credentials'

test('a stopped server pauses editing and a restarted one ends the lost session', async ({ browser }) => {
  let server = await startServer()
  const { context, page } = await host(browser, { url: server.url })
  try {
    await type(page, 'before the crash'); await converged([page], ['before the crash'])
    await server.stop(); await paused(page)
    expect(await logOf(page)).toContain('Disconnected; editing paused')
    await type(page, 'IGNORED'); await expect(editor(page)).not.toContainText('IGNORED')
    // Sessions live in memory, so the restarted server cannot know this one.
    server = await startServer(server.port)
    await expect.poll(() => logOf(page), { timeout: 15_000 }).toContain('Invalid credentials')
    await paused(page)
    expect(await page.evaluate(key => sessionStorage.getItem(key), credentials)).toBeNull()
    expect((await snapshot(page)).invitation).toBe('')
    const attempts = (await logOf(page)).split('Disconnected').length
    await page.waitForTimeout(3_500)
    expect((await logOf(page)).split('Disconnected').length).toBe(attempts)
    const before = await joins(page)
    await action(page, 'Host project', { name: 'Again' }); await rejoined(page, before)
    await type(page, 'fresh start'); await converged([page], ['fresh start'])
  } finally { await context.close(); await server.stop() }
})
test('reconnecting keeps trying through a longer outage', async ({ browser }) => {
  const network = await faultyNetwork(), { context, page } = await host(browser, { url: network.url })
  try {
    const before = await joins(page)
    network.cut()
    // Several refused attempts, not just the first one.
    await expect.poll(async () => (await logOf(page)).split('Transport error').length - 1, { timeout: 20_000 }).toBeGreaterThanOrEqual(3)
    await paused(page)
    network.restore(); await rejoined(page, before)
    await type(page, 'still here'); await converged([page], ['still here'])
  } finally { await context.close(); await network.close() }
})
for (const [name, value] of [
  ['expired', JSON.stringify({ session: crypto.randomUUID(), token: crypto.randomUUID(), id: crypto.randomUUID() })],
  ['corrupt', '{"session":'],
]) test(`${name} stored credentials are forgotten and hosting still works`, async ({ page }) => {
  await page.goto('/'); await ready(page)
  await page.evaluate(([key, value]) => sessionStorage.setItem(key, value), [credentials, value])
  await page.reload(); await ready(page)
  await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), credentials)).toBeNull()
  await paused(page)
  await action(page, 'Host project', { name: 'Host' }); await joined(page)
  await type(page, 'works'); await converged([page], ['works'])
})
test('joining during an outage fails visibly and succeeds when retried', async ({ browser }) => {
  const network = await faultyNetwork(), owner = await host(browser), context = await browser.newContext()
  try {
    const page = await context.newPage()
    await page.goto(`${network.url}/${new URL(owner.invitation).hash}`); await ready(page)
    // The workbench must have started: it cannot load its own workers offline.
    const loaded = () => page.workers().map(worker => worker.url().split('/').at(-1))
    await expect.poll(loaded).toEqual(expect.arrayContaining(['fileSystemWorkerMain.js', 'textMeasurementWorkerMain.js']))
    await expect(page.locator('.TitleBar').getByText('File', { exact: true })).toBeVisible()
    await expect(page.locator('.Explorer')).toBeVisible()
    network.cut()
    await expect(action(page, 'Join project', { name: 'Guest' })).rejects.toThrow('Failed to fetch')
    expect(await snapshot(page)).toMatchObject({ connected: false, invitation: '' })
    network.restore()
    await action(page, 'Join project', { name: 'Guest' }); await joined(page)
    await converged([owner.page, page])
    expect((await snapshot(owner.page)).members).toHaveLength(2)
  } finally { await context.close(); await owner.context.close(); await network.close() }
})
test('leaving while offline does not reconnect later', async ({ browser }) => {
  const network = await faultyNetwork()
  const g = await group(browser, ['Guest'], { origins: { Guest: network.url } })
  try {
    const guest = g.guests.Guest, before = await joins(guest)
    network.cut(); await paused(guest); await action(guest, 'Leave'); network.restore()
    await guest.waitForTimeout(4_000)
    await paused(guest)
    expect(await joins(guest)).toBe(before)
    await expect(guest.locator('.Editor:visible')).toHaveCount(0)
    expect((await snapshot(g.host)).members.find((m: any) => m.name === 'Guest').online).toBe(false)
    await type(g.host, 'alone'); await converged([g.host], ['alone'])
  } finally { await g.close(); await network.close() }
})
test('a malformed update is rejected and the writer recovers', async ({ browser }) => {
  const g = await group(browser, ['Writer'])
  try {
    const writer = g.guests.Writer, before = await joins(writer), untouched = await texts(g.host)
    const transport = writer.workers().find(worker => worker.url().endsWith('/transport-worker.js'))!
    await transport.evaluate(() => (globalThis as any).onmessage({ data: { type: 'send', message: { type: 'update', update: 'AQIDBAUG', sequence: 999 } } }))
    await rejoined(writer, before)
    expect(await logOf(writer)).toContain('Server rejected operation')
    expect(await converged(g.all)).toEqual(untouched)
    await type(writer, 'valid again'); await converged(g.all, ['valid again'])
  } finally { await g.close() }
})
