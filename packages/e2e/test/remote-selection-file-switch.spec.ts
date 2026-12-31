import { test, expect } from '@playwright/test'
import { action, editor, joined, openFile, snapshot } from './workbench.ts'

test('switching files hides the selection of another user in the previous file', async ({ browser }) => {
  const hostContext = await browser.newContext(), guestContext = await browser.newContext()
  try {
    const host = await hostContext.newPage(), guest = await guestContext.newPage()
    const files = { 'README.md': '# Shared project\n', 'index.html': '', 'src/main.js': 'const answer = 42\n' }
    await host.goto('/'); await action(host, 'Host project', { name: 'Host', files }); await joined(host)
    await guest.goto((await snapshot(host)).invitation); await action(guest, 'Join project', { name: 'Guest' }); await joined(guest)
    await openFile(host, 'README.md'); await openFile(guest, 'README.md')
    await editor(guest).locator('textarea').focus()
    await guest.keyboard.press('ControlOrMeta+Home')
    for (let i = 0; i < 8; i++) await guest.keyboard.press('Shift+ArrowRight')

    const selections = host.locator('.remote-selection'), cursors = host.locator('.remote-cursor')
    await expect(selections).toHaveCount(1); await expect(cursors).toHaveCount(1)
    // The overlay is redrawn for each key. Wait until all eight characters are selected.
    await expect.poll(async () => (await selections.boundingBox())?.width ?? 0).toBeGreaterThan(65)
    const shown = await selections.boundingBox()

    // Only the host switches files. Nobody types, and the guest sends nothing.
    const explorer = host.getByRole('tree', { name: 'Files Explorer' })
    await explorer.getByText('index.html', { exact: true }).click()
    await expect(host.getByRole('tab', { name: 'index.html' })).toHaveAttribute('aria-selected', 'true')
    await expect(selections).toHaveCount(0); await expect(cursors).toHaveCount(0)

    // An already open tab shows the selection again, at the same position.
    await host.getByRole('tab', { name: 'README.md' }).click()
    await expect(selections).toHaveCount(1); await expect(cursors).toHaveCount(1)
    await expect.poll(() => selections.boundingBox()).toEqual(shown)

    // Peers that are in the opened file are shown without further input.
    await openFile(guest, 'src/main.js')
    await expect(cursors).toHaveCount(0); await expect(selections).toHaveCount(0)
    await openFile(host, 'src/main.js')
    await expect(cursors).toHaveCount(1)

    // Closing the active tab falls back to a file without peers.
    await host.getByRole('tab', { name: 'main.js' }).getByRole('button', { name: 'Close' }).click()
    await expect(host.getByRole('tab', { name: 'main.js' })).toHaveCount(0)
    await expect(cursors).toHaveCount(0)
  } finally { await guestContext.close(); await hostContext.close() }
})
