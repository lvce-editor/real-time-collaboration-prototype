import { test, expect, type Page } from '@playwright/test'
import { action, append, editor, focus, group, host as hostSession, joined, nativeState, pair, paused, rejoined, joins, snapshot, texts } from './workbench.ts'
import { faultyNetwork, startServer } from './network.ts'

const notices = (page: Page) => page.locator('.collaboration-notices [data-notice]')
const button = (page: Page, name: string) => notices(page).getByRole('button', { name, exact: true })
const status = (page: Page) => page.locator('.StatusBar [name="Collaboration"]').first()
const readme = async (page: Page) => (await texts(page))['README.md']

test('a blocked edit explains read-only access and leads to approval and typing', async ({ browser }) => {
  const p = await pair(browser)
  try {
    await expect(status(p.host)).toContainText('Host: Host, 2 online')
    await expect(status(p.guest)).toContainText('Guest: Read-only')
    const before = await readme(p.guest)
    await editor(p.guest).locator('.EditorRow').first().click()
    await p.guest.keyboard.type('hello', { delay: 20 }); await p.guest.keyboard.press('Backspace'); await p.guest.keyboard.press('Enter')
    await expect(notices(p.guest)).toHaveCount(1)
    await expect(notices(p.guest)).toContainText('You have read-only access. Host decides who can edit.')
    await expect(p.guest.getByRole('status', { name: 'Collaboration' })).toHaveAttribute('aria-live', 'polite')
    expect(await readme(p.guest)).toBe(before)
    await expect(editor(p.guest).locator('textarea')).toBeFocused()
    await button(p.guest, 'Request write access').click()
    await expect(notices(p.guest)).toContainText('You asked Host for write access')
    await expect(status(p.guest)).toContainText('access requested')
    // The host answers without opening any menu, and keeps typing meanwhile.
    await append(p.host, ' first')
    await expect(notices(p.host)).toContainText('Guest asks for write access.')
    await expect(editor(p.host).locator('textarea')).toBeFocused()
    await button(p.host, 'Allow').click()
    await expect(notices(p.host)).toHaveCount(0)
    await expect(editor(p.host).locator('textarea')).toBeFocused()
    await expect(notices(p.guest)).toContainText('Host gave you write access. You can edit now.')
    await expect(status(p.guest)).toContainText('Can edit')
    // No click or focus is needed to continue.
    await p.guest.keyboard.type('typed')
    await expect.poll(() => readme(p.host)).toContain('typed')
    const participants = action(p.host, 'Participants')
    await p.host.getByRole('option').filter({ hasText: 'Guest · can edit · select to make read-only' }).click(); await participants
    await expect(notices(p.guest)).toContainText('Host changed your access to read-only.')
    await expect(button(p.guest, 'Request write access')).toBeVisible()
  } finally { await p.close() }
})
test('reading, selecting and copying work for a guest without any message', async ({ browser }) => {
  const p = await pair(browser)
  try {
    await p.gc.grantPermissions(['clipboard-read', 'clipboard-write'])
    await p.guest.evaluate(() => navigator.clipboard.writeText('unchanged'))
    await editor(p.guest).locator('.EditorRow').first().click()
    for (const key of ['ArrowDown', 'ArrowLeft', 'End', 'Shift+ArrowLeft', 'Escape', 'Shift', 'ControlOrMeta+a', 'ControlOrMeta+c']) await p.guest.keyboard.press(key)
    await expect.poll(() => p.guest.evaluate(() => navigator.clipboard.readText())).toContain('Edit together.')
    await expect(notices(p.guest)).toHaveCount(0)
    await p.guest.keyboard.press('ControlOrMeta+v')
    await expect(notices(p.guest)).toHaveCount(1)
    expect((await nativeState(p.guest)).text).toBe(await readme(p.host))
  } finally { await p.close() }
})
test('the host can decline, postpone and answer several requests', async ({ browser }) => {
  // Names come from other people and must stay text.
  const name = '<img src=x onerror=alert(1)>'
  const p = await group(browser, [name, 'Bo'], { writers: [] })
  try {
    const first = p.guests[name], second = p.guests.Bo
    await focus(first); await first.keyboard.type('x'); await button(first, 'Request write access').click()
    await expect(notices(p.host)).toContainText(`${name} asks for write access.`)
    await expect(p.host.locator('.collaboration-notices img')).toHaveCount(0)
    await focus(second); await second.keyboard.type('x'); await button(second, 'Request write access').click()
    await expect(notices(p.host)).toContainText('1 more waiting.')
    await expect(notices(p.host)).toHaveCount(1)
    await button(p.host, 'Decline').click()
    await expect(notices(first)).toContainText('Host declined your request for write access.')
    await expect(first.locator('body')).toHaveAttribute('data-collaboration-readonly', 'true')
    await expect(notices(p.host)).toContainText('Bo asks for write access.')
    // A dismissed request stays reachable through the status bar.
    await button(p.host, 'Dismiss').click()
    await expect(notices(p.host)).toHaveCount(0)
    await expect(status(p.host)).toContainText('1 request')
    await button(first, 'Ask again').click()
    await expect(notices(p.host)).toContainText(`${name} asks for write access.`)
    await status(p.host).click()
    await p.host.getByRole('option', { name: 'Allow Bo to edit', exact: true }).click()
    await expect(status(second)).toContainText('Can edit')
  } finally { await p.close() }
})
test('a guest can request access with the keyboard only', async ({ browser }) => {
  const p = await pair(browser)
  try {
    await focus(p.guest); await p.guest.keyboard.type('x')
    await expect(button(p.guest, 'Request write access')).toBeVisible()
    await p.guest.keyboard.press('Tab')
    await expect(button(p.guest, 'Request write access')).toBeFocused()
    await p.guest.keyboard.press('Escape')
    await expect(notices(p.guest)).toHaveCount(0)
    await expect(editor(p.guest).locator('textarea')).toBeFocused()
    await p.guest.keyboard.type('x'); await expect(notices(p.guest)).toHaveCount(1)
    await p.guest.keyboard.press('Tab'); await p.guest.keyboard.press('Enter')
    await expect(notices(p.host)).toContainText('Guest asks for write access.')
    await expect(editor(p.guest).locator('textarea')).toBeFocused()
    await button(p.host, 'Allow').focus(); await p.host.keyboard.press('Enter')
    await expect(status(p.guest)).toContainText('Can edit')
    await p.guest.keyboard.type('keyboard')
    await expect.poll(() => readme(p.host)).toContain('keyboard')
  } finally { await p.close() }
})
test('a request reaches an invited host who returns later', async ({ browser }) => {
  const p = await pair(browser)
  try {
    await p.host.goto('about:blank')
    await expect(status(p.guest)).toContainText('host offline')
    await focus(p.guest); await p.guest.keyboard.type('x')
    await expect(notices(p.guest)).toContainText('Host is offline and will see your request when they return.')
    await button(p.guest, 'Request write access').click()
    await expect(notices(p.guest)).toContainText('Host is offline and will see your request for write access')
    await p.host.goto('/'); await joined(p.host)
    await button(p.host, 'Allow').click()
    await expect(notices(p.guest)).toContainText('You can edit now.')
  } finally { await p.close() }
})
test('a lost connection is told apart from missing access', async ({ browser }) => {
  const network = await faultyNetwork()
  try {
    const p = await group(browser, ['Guest'], { origins: { Guest: network.url } })
    try {
      const guest = p.guests.Guest, before = await joins(guest)
      await expect(status(guest)).toContainText('Can edit')
      network.cut(); await paused(guest)
      await expect(status(guest)).toContainText('Reconnecting')
      await focus(guest); await guest.keyboard.type('lost')
      await expect(notices(guest)).toHaveCount(1)
      await expect(notices(guest)).toContainText('Connection lost. Editing is paused')
      await expect(notices(guest)).not.toContainText('read-only')
      // The change of access is still reported when it happened meanwhile.
      await action(p.host, 'Permission', { id: (await snapshot(guest)).self.id, role: 'reader' })
      network.restore(); await rejoined(guest, before)
      await expect(notices(guest)).toContainText('Host changed your access to read-only.')
      await expect(notices(guest)).toHaveCount(1)
      expect(await readme(p.host)).not.toContain('lost')
    } finally { await p.close() }
  } finally { await network.close() }
})
test('leaving removes every message and invitations explain themselves', async ({ browser }) => {
  const owner = await hostSession(browser), context = await browser.newContext()
  try {
    const guest = await context.newPage()
    await guest.goto(owner.invitation)
    await expect(status(guest)).toContainText('Collaborate')
    await expect(notices(guest)).toContainText('You are invited to a shared project.')
    await button(guest, 'Join').click()
    await expect(guest.locator('.QuickPick input')).toHaveValue('Collaborator')
    await guest.locator('.QuickPick input').fill('Guest'); await guest.keyboard.press('Enter'); await joined(guest)
    await expect(notices(guest)).toHaveCount(0)
    await focus(guest); await guest.keyboard.type('x'); await expect(notices(guest)).toHaveCount(1)
    await button(guest, 'Request write access').click(); await expect(notices(owner.page)).toHaveCount(1)
    await action(guest, 'Leave')
    await expect(notices(guest)).toHaveCount(0); await expect(status(guest)).toContainText('Collaborate')
    // Nobody is left to receive the answer.
    await expect(notices(owner.page)).toHaveCount(0)
    await action(guest, 'Join project', { name: 'Guest', session: '11111111-1111-4111-8111-111111111111' }).catch(() => {})
    await expect(notices(guest)).toContainText('Could not join the project. Session unavailable or expired.')
  } finally { await context.close(); await owner.context.close() }
})
test('development guests learn that a reloaded host or server is gone', async ({ browser }) => {
  let server = await startServer(undefined, ['--dev'])
  const context = await browser.newContext()
  try {
    const host = await context.newPage(); await host.goto(server.url); await joined(host)
    const guest = await context.newPage(); await guest.goto(server.url); await joined(guest)
    await focus(guest); await guest.keyboard.type('x'); await button(guest, 'Request write access').click()
    await expect(notices(host)).toContainText('user-2 asks for write access.')
    await host.reload(); await joined(host)
    // A reload creates a new reader. Nobody is promoted, and nobody waits in vain.
    await expect(status(host)).toContainText('user-3: Read-only, host offline')
    await focus(guest); await guest.keyboard.type('x')
    await expect(notices(guest)).toContainText('The host left, so nobody can grant write access.')
    await expect(button(guest, 'Request write access')).toHaveCount(0)
    await server.stop(); server = await startServer(server.port, ['--dev'])
    await expect(notices(guest)).toContainText('The dev server was restarted', { timeout: 15_000 })
    await button(guest, 'Reload').click()
    await joined(guest); await expect(status(guest)).toContainText('user-1: Host')
  } finally { await context.close(); await server.stop() }
})
