import { test, expect } from '@playwright/test'
import { action, converged, grant, group, join, joined, joins, logOf, memberOf, openFile, paused, rejoined, revoke, snapshot, texts, type } from './workbench.ts'
import { faultyNetwork } from './network.ts'

test.setTimeout(60_000)

test('a host losing its connection returns as host and can still approve guests', async ({ browser }) => {
  const network = await faultyNetwork()
  const g = await group(browser, ['Guest'], { writers: [], origins: { Host: network.url } })
  try {
    const { id } = (await snapshot(g.host)).self, before = await joins(g.host)
    network.cut(); await paused(g.host)
    await expect.poll(async () => (await memberOf(g.guests.Guest, 'Host')).online).toBe(false)
    network.restore(); await rejoined(g.host, before)
    expect((await snapshot(g.host)).self).toMatchObject({ id, role: 'host' })
    await expect.poll(async () => (await memberOf(g.guests.Guest, 'Host')).online).toBe(true)
    await grant(g.host, g.guests.Guest); await type(g.guests.Guest, 'approved later')
    await converged(g.all, ['approved later'])
  } finally { await g.close(); await network.close() }
})
test('repeated connection drops keep every acknowledged edit exactly once', async ({ browser }) => {
  const network = await faultyNetwork()
  const g = await group(browser, ['Flaky'], { origins: { Flaky: network.url } })
  try {
    const contributions: string[] = []
    for (let round = 0; round < 3; round++) {
      const before = await joins(g.guests.Flaky)
      contributions.push(`flaky-${round};`); await type(g.guests.Flaky, `flaky-${round};`); await converged(g.all, contributions)
      network.drop()
      contributions.push(`host-${round};`); await type(g.host, `host-${round};`)
      await rejoined(g.guests.Flaky, before)
    }
    await converged(g.all, contributions)
    expect((await snapshot(g.host)).members).toHaveLength(2)
  } finally { await g.close(); await network.close() }
})
test('several guests returning together after an outage all catch up', async ({ browser }) => {
  const network = await faultyNetwork(), names = ['Ann', 'Ben', 'Cat']
  const g = await group(browser, names, { origins: Object.fromEntries(names.map(name => [name, network.url])) })
  try {
    const guests = names.map(name => g.guests[name]), before = await Promise.all(guests.map(joins))
    network.cut(); await Promise.all(guests.map(page => paused(page)))
    await type(g.host, 'during the outage'); await expect.poll(async () => (await snapshot(g.host)).pending).toBe(0)
    network.restore(); await Promise.all(guests.map((page, index) => rejoined(page, before[index])))
    await converged(g.all, ['during the outage'])
    await Promise.all(guests.map((page, index) => type(page, `back-${names[index]}`)))
    await converged(g.all, names.map(name => `back-${name}`))
    for (const page of g.all) await expect.poll(async () => (await snapshot(page)).members.filter((m: any) => m.online).length).toBe(4)
  } finally { await g.close(); await network.close() }
})
test('permission changes made while a guest is offline apply when it returns', async ({ browser }) => {
  const network = await faultyNetwork()
  const g = await group(browser, ['Away'], { origins: { Away: network.url } })
  try {
    const guest = g.guests.Away, body = guest.locator('body')
    let before = await joins(guest)
    network.cut(); await paused(guest); await revoke(g.host, guest)
    network.restore(); await rejoined(guest, before)
    expect((await snapshot(guest)).self.role).toBe('reader')
    await expect(body).toHaveAttribute('data-collaboration-readonly', 'true')
    before = await joins(guest)
    network.cut(); await paused(guest)
    await action(g.host, 'Permission', { id: (await snapshot(guest)).self.id, role: 'writer' })
    network.restore(); await rejoined(guest, before)
    await expect(body).toHaveAttribute('data-collaboration-readonly', 'false')
    await type(guest, 'writer again'); await converged(g.all, ['writer again'])
  } finally { await g.close(); await network.close() }
})
test('edits made in several files during an outage arrive after reconnecting', async ({ browser }) => {
  const network = await faultyNetwork(), files = { 'one.txt': 'one\n', 'two.txt': 'two\n', 'src/three.txt': 'three\n' }
  const g = await group(browser, ['Away'], { files, origins: { Away: network.url } })
  try {
    const guest = g.guests.Away
    await openFile(guest, 'two.txt'); await type(guest, 'mine'); await converged(g.all, ['mine'])
    const before = await joins(guest)
    network.cut(); await paused(guest)
    for (const file of Object.keys(files)) { await openFile(g.host, file); await type(g.host, `[missed ${file}]`) }
    network.restore(); await rejoined(guest, before)
    await converged(g.all, ['mine', ...Object.keys(files).map(file => `[missed ${file}]`)])
    expect((await snapshot(guest)).currentFile).toBe('two.txt')
  } finally { await g.close(); await network.close() }
})
test('a silently stalled connection is replaced and its lost edit is reported', async ({ browser }) => {
  const network = await faultyNetwork()
  const g = await group(browser, ['Stalled'], { origins: { Stalled: network.url } })
  try {
    const guest = g.guests.Stalled, before = await joins(guest)
    network.stall('both'); await type(guest, 'NEVER SENT')
    await expect.poll(async () => (await snapshot(guest)).pending).toBeGreaterThan(0)
    await paused(guest, 15_000)
    network.restore(); await rejoined(guest, before)
    expect(await logOf(guest)).toContain('unacknowledged edits may have been discarded')
    const project = await converged(g.all)
    expect(project['README.md']).not.toContain('NEVER SENT')
    await type(guest, 'sent again'); await converged(g.all, ['sent again'])
  } finally { await g.close(); await network.close() }
})
test('an edit accepted without its acknowledgement survives reconnecting once', async ({ browser }) => {
  const network = await faultyNetwork()
  const g = await group(browser, ['Guest'], { origins: { Guest: network.url } })
  try {
    const guest = g.guests.Guest, before = await joins(guest)
    network.stall('down'); await type(guest, 'committed once')
    await expect.poll(async () => (await texts(g.host))['README.md']).toContain('committed once')
    expect((await snapshot(guest)).pending).toBeGreaterThan(0)
    network.restore(); await rejoined(guest, before)
    await converged(g.all, ['committed once'])
  } finally { await g.close(); await network.close() }
})
test('reloading while others keep typing loses nothing', async ({ browser }) => {
  const g = await group(browser, ['Reloader', 'Typist'])
  try {
    await type(g.guests.Reloader, 'before reload'); await converged(g.all, ['before reload'])
    const words = Array.from({ length: 12 }, (_, index) => `word${index};`)
    const typing = (async () => { for (const word of words) { await type(g.guests.Typist, word); await g.host.waitForTimeout(150) } })()
    await Promise.all([typing, g.guests.Reloader.reload().then(() => joined(g.guests.Reloader))])
    await type(g.guests.Reloader, 'after reload')
    await converged(g.all, ['before reload', ...words, 'after reload'])
    expect((await snapshot(g.host)).members).toHaveLength(3)
  } finally { await g.close() }
})
test('leaving and joining again starts as a new reader with the current project', async ({ browser }) => {
  const g = await group(browser, ['Guest'])
  try {
    const guest = g.guests.Guest, first = (await snapshot(guest)).self.id, before = await joins(guest)
    await type(guest, 'first visit'); await converged(g.all, ['first visit'])
    await action(guest, 'Leave'); await paused(guest)
    await expect.poll(async () => (await memberOf(g.host, 'Guest')).online).toBe(false)
    await type(g.host, 'between visits')
    await action(guest, 'Join project', { name: 'Returned' }); await rejoined(guest, before)
    const { self, members } = await snapshot(guest)
    expect(self).toMatchObject({ name: 'Returned', role: 'reader' }); expect(self.id).not.toBe(first)
    expect(members.filter((m: any) => m.online).map((m: any) => m.name).sort()).toEqual(['Host', 'Returned'])
    await grant(g.host, guest); await type(guest, 'second visit')
    await converged(g.all, ['first visit', 'between visits', 'second visit'])
    await converged([await join(browser, `/${g.id}`, 'Late'), ...g.all], ['second visit'])
  } finally { await g.close() }
})
