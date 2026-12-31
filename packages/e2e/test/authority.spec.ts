import { test, expect, type Page } from '@playwright/test'
import { action, collaborationWorker, converged, editor, group, host as hostSession, join, joined, joins, logOf, memberOf, paused, rejoined, snapshot, texts, type } from './workbench.ts'

test.setTimeout(60_000)
const status = (page: Page) => page.locator('.StatusBar [name="Collaboration"]').first()

// A modified client can send anything. It uses its own connection, so the relay
// accepts it, and only the other participants can refuse it.
const forge = (page: Page, to: string | string[], message: Record<string, unknown> = {}) => collaborationWorker(page).evaluate(({ message, to }) => {
  const session = (globalThis as any).collaborationSession, doc = new session.doc.constructor()
  let update = ''
  doc.on('update', (data: Uint8Array) => { update = btoa(String.fromCharCode(...data)) })
  doc.getText('README.md').insert(0, 'FORGED')
  session.connection.send(to, { type: 'update', update, sequence: 1, ...message })
}, { message, to })

test('a reader who bypasses the interface cannot change the project of anybody', async ({ browser }) => {
  const g = await group(browser, ['Reader', 'Other'], { writers: [] })
  try {
    const { Other: other, Reader: reader } = g.guests, untouched = await texts(g.host)
    const otherId = (await snapshot(other)).self.id, hostId = (await snapshot(g.host)).self.id, { id } = (await snapshot(reader)).self
    let before = await joins(reader)
    await forge(reader, 'owner'); await rejoined(reader, before)
    expect(await logOf(reader)).toContain('Write access required')
    // Directly to another guest, also under the name of the host.
    await forge(reader, [otherId]); await forge(reader, [otherId], { from: hostId, sender: hostId })
    await forge(reader, [otherId], { type: 'member', member: { id: otherId, name: 'Other', role: 'writer', color: '#fff', online: true, requested: false } })
    // Nor can they approve themselves.
    before = await joins(reader)
    await forge(reader, 'owner', { type: 'permission', id, role: 'writer' }); await rejoined(reader, before)
    expect(await logOf(reader)).toContain('Host approval required')
    // Sent on the same connections as the forged messages, and after them.
    await type(g.host, 'genuine'); const project = await converged(g.all, ['genuine'])
    expect(project).toEqual({ ...untouched, 'README.md': `${untouched['README.md']}genuine` })
    for (const page of [reader, other]) { expect((await snapshot(page)).self.role).toBe('reader'); await expect(editor(page)).not.toContainText('FORGED') }
  } finally { await g.close() }
})
test('writers pause while the host reloads, and nothing that was shared is lost', async ({ browser }) => {
  const g = await group(browser, ['Writer'])
  try {
    const writer = g.guests.Writer
    await type(writer, 'before;'); await converged(g.all, ['before;'])
    await g.host.goto('about:blank')
    await expect(status(writer)).toContainText('Paused, host offline')
    await expect(writer.locator('body')).toHaveAttribute('data-collaboration-readonly', 'true')
    // The project stays readable.
    await type(writer, 'IGNORED'); await expect(editor(writer)).toContainText('before;'); await expect(editor(writer)).not.toContainText('IGNORED')
    await expect(writer.locator('.collaboration-notices [data-notice]')).toContainText('Host is offline. Editing is paused until they return.')
    await g.host.goto('/'); await joined(g.host)
    expect((await snapshot(g.host)).self.role).toBe('host')
    await expect(status(writer)).toContainText('Can edit'); await joined(writer)
    await type(writer, 'after;'); await type(g.host, 'host;')
    const project = await converged(g.all, ['before;', 'after;', 'host;'])
    expect(project['README.md']).not.toContain('IGNORED')
    expect((await snapshot(g.host)).members).toHaveLength(2)
  } finally { await g.close() }
})
test('a guest who joins while the host is away gets the project when they return', async ({ browser }) => {
  const owner = await hostSession(browser), context = await browser.newContext()
  try {
    await type(owner.page, 'shared earlier'); await converged([owner.page], ['shared earlier'])
    await owner.page.goto('about:blank')
    const guest = await context.newPage()
    await guest.goto(owner.invitation); await action(guest, 'Join project', { name: 'Early' })
    await expect(status(guest)).toContainText('Waiting for the host'); await paused(guest)
    await expect(guest.locator('.collaboration-notices [data-notice]')).toContainText('The project opens as soon as they return.')
    await owner.page.goto('/'); await joined(owner.page); await joined(guest)
    await expect(editor(guest)).toContainText('shared earlier')
    await expect.poll(async () => (await memberOf(owner.page, 'Early'))?.online).toBe(true)
    const late = await join(browser, owner.invitation, 'Late')
    await converged([owner.page, guest, late], ['shared earlier']); await late.context().close()
  } finally { await context.close(); await owner.context.close() }
})
