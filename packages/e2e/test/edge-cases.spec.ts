import { test, expect } from '@playwright/test'
import { action, converged, focus, group, joined, nativeState, ready, revoke, snapshot, texts, type } from './workbench.ts'

test.setTimeout(60_000)

test('two users can start writing in an empty file at once', async ({ browser }) => {
  const g = await group(browser, ['Guest'], { files: { 'empty.txt': '' } })
  try {
    expect(await converged(g.all)).toEqual({ 'empty.txt': '' })
    await Promise.all([type(g.host, 'HOST'), type(g.guests.Guest, 'GUEST')])
    expect((await converged(g.all, ['HOST', 'GUEST']))['empty.txt']).toHaveLength(9)
  } finally { await g.close() }
})
test('emoji, combining and right-to-left text converge unchanged', async ({ browser }) => {
  const g = await group(browser, ['Guest'], { files: { 'unicode.txt': '日本語 👩‍👩‍👧\n' } })
  try {
    await Promise.all([type(g.host, '[🎉 e\u0301]'), type(g.guests.Guest, '[שלום 🇩🇪]')])
    const project = await converged(g.all, ['[🎉 e\u0301]', '[שלום 🇩🇪]', '日本語 👩‍👩‍👧\n'])
    expect(project['unicode.txt']).not.toContain('\ufffd')
  } finally { await g.close() }
})
test('Windows line endings are normalized for every participant', async ({ browser }) => {
  const g = await group(browser, ['Guest'], { files: { 'windows.txt': 'one\r\ntwo\rthree\r\n' } })
  try {
    await type(g.guests.Guest, 'four')
    expect(await converged(g.all, ['four'])).toEqual({ 'windows.txt': 'one\ntwo\nthree\nfour' })
  } finally { await g.close() }
})
test('a large multiline insert arrives complete while a peer types', async ({ browser }) => {
  const g = await group(browser, ['Guest'])
  try {
    const block = Array.from({ length: 1_000 }, (_, index) => `line ${index} of a large paste`).join('\n')
    await Promise.all([type(g.guests.Guest, block), type(g.host, 'small edit', 'Home')])
    await converged(g.all, ['small edit', block])
  } finally { await g.close() }
})
test('overlapping deletions remove the text once and keep the rest', async ({ browser }) => {
  const g = await group(browser, ['Guest'], { files: { 'letters.txt': 'abcdefghij' } })
  try {
    const select = async (page: typeof g.host, start: number, length: number) => {
      await focus(page); await page.keyboard.press('ControlOrMeta+Home')
      for (let i = 0; i < start; i++) await page.keyboard.press('ArrowRight')
      for (let i = 0; i < length; i++) await page.keyboard.press('Shift+ArrowRight')
    }
    await Promise.all([select(g.host, 2, 4), select(g.guests.Guest, 4, 4)])
    await expect.poll(async () => (await nativeState(g.host)).caret).toEqual([0, 6])
    await expect.poll(async () => (await nativeState(g.guests.Guest)).caret).toEqual([0, 8])
    await Promise.all(g.all.map(page => page.keyboard.press('Delete')))
    await expect.poll(async () => (await texts(g.host))['letters.txt']).toBe('abij')
    expect(await converged(g.all)).toEqual({ 'letters.txt': 'abij' })
  } finally { await g.close() }
})
test('undo after a remote edit never removes the text of a peer', async ({ browser }) => {
  const g = await group(browser, ['Guest'])
  try {
    await type(g.host, 'host text;'); await converged(g.all, ['host text;'])
    await type(g.guests.Guest, 'guest text;'); await converged(g.all, ['host text;', 'guest text;'])
    for (let i = 0; i < 3; i++) await g.host.keyboard.press('ControlOrMeta+z')
    await type(g.host, 'typed after undo'); await converged(g.all, ['guest text;', 'typed after undo'])
  } finally { await g.close() }
})
test('revoking access while a guest types ends in one agreed document', async ({ browser }) => {
  const g = await group(browser, ['Guest'])
  try {
    const guest = g.guests.Guest
    await type(guest, 'typed:')
    const typing = guest.keyboard.type('0123456789'.repeat(6), { delay: 25 })
    await expect.poll(async () => (await texts(g.host))['README.md']).toContain('typed:012')
    await revoke(g.host, guest); await typing
    await expect(guest.locator('body')).toHaveAttribute('data-collaboration-readonly', 'true')
    const { 'README.md': text } = await converged(g.all)
    const typed = text.slice(text.indexOf('typed:') + 'typed:'.length)
    expect('0123456789'.repeat(6).startsWith(typed)).toBe(true)
    expect((await snapshot(guest)).self.role).toBe('reader')
    await type(g.host, 'host continues'); await converged(g.all, ['host continues'])
  } finally { await g.close() }
})
test('invalid projects are refused with a reason and leave the workbench usable', async ({ page }) => {
  await page.goto('/'); await ready(page)
  for (const [files, reason] of [
    [{}, 'Project limit'],
    [{ 'big.txt': 'x'.repeat(500_001) }, 'Project limit'],
    [Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`${index}.txt`, ''])), 'Project limit'],
    [{ '../outside.txt': 'no' }, 'Invalid text file'],
    [{ '/absolute.txt': 'no' }, 'Invalid text file'],
  ] as const) {
    await expect(action(page, 'Host project', { name: 'Host', files })).rejects.toThrow(reason)
    expect(await snapshot(page)).toMatchObject({ connected: false, invitation: '', files: [] })
  }
  await action(page, 'Host project', { name: 'Host', files: { 'my notes.txt': 'allowed' } }); await joined(page)
  expect(await converged([page])).toEqual({ 'my notes.txt': 'allowed' })
})
