import { test, expect } from '@playwright/test'
import { action, converged, focus, group, host, join, memberOf, nativeState, openFile, revoke, snapshot, texts, type } from './workbench.ts'

test.setTimeout(60_000)

test('five writers inserting at the same position keep every contribution', async ({ browser }) => {
  const g = await group(browser, ['Ann', 'Ben', 'Cat', 'Dan'])
  try {
    const markers = g.all.map((_, index) => `<writer-${index}>`)
    await Promise.all(g.all.map((page, index) => type(page, markers[index], 'Home')))
    const project = await converged(g.all, markers)
    expect(project['README.md']).toMatch(/^(<writer-\d>){5}# Shared project\n\nEdit together\.\n$/)
  } finally { await g.close() }
})
test('interleaved keystrokes of three users never mix or drop characters', async ({ browser }) => {
  const files = { 'lines.txt': 'host:\nann:\nben:\n' }
  const g = await group(browser, ['Ann', 'Ben'], { files })
  try {
    const words = ['abcdefghijklmnop', 'ABCDEFGHIJKLMNOP', '0123456789012345']
    await Promise.all(g.all.map(async (page, line) => {
      await focus(page); await page.keyboard.press('ControlOrMeta+Home')
      for (let i = 0; i < line; i++) await page.keyboard.press('ArrowDown')
      await page.keyboard.press('End')
      await expect.poll(async () => (await nativeState(page)).caret).toEqual([line, files['lines.txt'].split('\n')[line].length])
    }))
    await Promise.all(g.all.map((page, index) => page.keyboard.type(words[index], { delay: 30 })))
    const project = await converged(g.all, words)
    expect(project['lines.txt']).toBe(`host:${words[0]}\nann:${words[1]}\nben:${words[2]}\n`)
  } finally { await g.close() }
})
test('guests joining at the same time receive one complete roster and project', async ({ browser }) => {
  const names = ['Ann', 'Ben', 'Cat', 'Dan']
  const g = await group(browser, names, { writers: [] })
  try {
    for (const page of g.all) {
      await expect.poll(async () => (await snapshot(page)).members.map((m: any) => m.name).sort()).toEqual([...names, 'Host'].sort())
      const { members } = await snapshot(page)
      expect(new Set(members.map((m: any) => m.id)).size).toBe(5)
      expect(new Set(members.map((m: any) => m.color)).size).toBe(5)
      expect(members.every((m: any) => m.online)).toBe(true)
      expect(members.filter((m: any) => m.role === 'host').map((m: any) => m.name)).toEqual(['Host'])
    }
    await type(g.host, 'welcome everyone')
    await converged(g.all, ['welcome everyone'])
  } finally { await g.close() }
})
test('writers editing different files at once do not affect each other', async ({ browser }) => {
  const files = { 'a.txt': 'a\n', 'b.txt': 'b\n', 'deep/er/c.txt': 'c\n' }
  const g = await group(browser, ['Ann', 'Ben'], { files })
  try {
    const paths = Object.keys(files)
    await Promise.all(g.all.map((page, index) => openFile(page, paths[index])))
    await Promise.all(g.all.map((page, index) => type(page, `edit-${index}`)))
    expect(await converged(g.all, ['edit-0', 'edit-1', 'edit-2'])).toEqual({ 'a.txt': 'a\nedit-0', 'b.txt': 'b\nedit-1', 'deep/er/c.txt': 'c\nedit-2' })
  } finally { await g.close() }
})
test('a reader follows several writers but cannot contribute', async ({ browser }) => {
  const g = await group(browser, ['Ann', 'Ben', 'Reader'], { writers: ['Ann', 'Ben'] })
  try {
    await Promise.all([type(g.host, 'by-host'), type(g.guests.Ann, 'by-ann'), type(g.guests.Ben, 'by-ben'), type(g.guests.Reader, 'by-reader')])
    const project = await converged(g.all, ['by-host', 'by-ann', 'by-ben'])
    expect(project['README.md']).not.toContain('by-reader')
    await expect(g.guests.Reader.locator('body')).toHaveAttribute('data-collaboration-readonly', 'true')
    expect((await memberOf(g.host, 'Reader')).role).toBe('reader')
  } finally { await g.close() }
})
test('a writer vanishing while others type leaves their session intact', async ({ browser }) => {
  const g = await group(browser, ['Ann', 'Ben', 'Gone'])
  try {
    await type(g.guests.Gone, 'last words'); await converged(g.all, ['last words'])
    await expect(g.host.locator('.remote-cursor-label').filter({ hasText: 'Gone' })).toBeVisible()
    await Promise.all([g.guests.Gone.context().close(), type(g.host, 'host stays'), type(g.guests.Ann, 'ann stays'), type(g.guests.Ben, 'ben stays')])
    const remaining = [g.host, g.guests.Ann, g.guests.Ben]
    await converged(remaining, ['last words', 'host stays', 'ann stays', 'ben stays'])
    for (const page of remaining) {
      await expect.poll(async () => (await memberOf(page, 'Gone')).online).toBe(false)
      await expect(page.locator('.remote-cursor-label').filter({ hasText: 'Gone' })).toHaveCount(0)
    }
  } finally { await g.close() }
})
test('cursors are shown for every peer in the same file only', async ({ browser }) => {
  const g = await group(browser, ['Ann', 'Ben', 'Cat'])
  try {
    await openFile(g.guests.Cat, 'src/main.js')
    for (const name of ['Ann', 'Ben', 'Cat']) await type(g.guests[name], `at-${name}`)
    await converged(g.all, ['at-Ann', 'at-Ben', 'at-Cat'])
    const labels = async () => (await g.host.locator('.remote-cursor-label').allTextContents()).sort()
    await expect.poll(labels).toEqual(['AAnn', 'BBen'])
    await openFile(g.host, 'src/main.js'); await expect.poll(labels).toEqual(['CCat'])
  } finally { await g.close() }
})
test('guests with the same name keep separate identities and permissions', async ({ browser }) => {
  const owner = await host(browser)
  const twins = await Promise.all([join(browser, owner.invitation, 'Twin'), join(browser, owner.invitation, 'Twin')])
  try {
    const ids = await Promise.all(twins.map(async page => (await snapshot(page)).self.id))
    expect(ids[0]).not.toBe(ids[1])
    for (const id of ids) await action(owner.page, 'Permission', { id, role: 'writer' })
    for (const page of twins) await expect(page.locator('body')).toHaveAttribute('data-collaboration-readonly', 'false')
    await revoke(owner.page, twins[0])
    await expect(twins[0].locator('body')).toHaveAttribute('data-collaboration-readonly', 'true')
    await Promise.all([type(twins[0], 'revoked twin'), type(twins[1], 'writing twin')])
    await converged([owner.page, ...twins], ['writing twin'])
    expect((await texts(owner.page))['README.md']).not.toContain('revoked twin')
  } finally { await Promise.all([owner.context, ...twins.map(page => page.context())].map(context => context.close())) }
})
