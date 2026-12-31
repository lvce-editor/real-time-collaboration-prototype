import { expect, test, type Page } from '@playwright/test'
import { host, join, joined, openFile } from './workbench.ts'
const icons = '/6803dac/extensions/builtin.vscode-icons/icons'
const explorerIcon = (page: Page, name: string) => page.getByRole('treeitem', { name, exact: true }).locator('img.FileIcon')
const tabIcon = (page: Page, name: string) => page.getByRole('tab').filter({ hasText: name }).first().locator('img.TabIcon')
// Language icons come from the language contributions of the Web extension list.
async function expectTypeIcons(page: Page) {
  await expect(explorerIcon(page, 'README.md')).toHaveAttribute('src', `${icons}/file_type_markdown.svg`)
  await expect(explorerIcon(page, 'index.html')).toHaveAttribute('src', `${icons}/file_type_html.svg`)
  const src = page.getByRole('treeitem', { name: 'src', exact: true })
  await expect(src).toBeVisible()
  // A reloaded explorer can restore the expanded folder, so start from a collapsed one.
  if (await src.getAttribute('aria-expanded') === 'true') await src.click()
  await expect(src).toHaveAttribute('aria-expanded', 'false')
  await expect(explorerIcon(page, 'src')).toHaveAttribute('src', `${icons}/folder_type_src.svg`)
  await src.click()
  await expect(src).toHaveAttribute('aria-expanded', 'true')
  await expect(explorerIcon(page, 'src')).toHaveAttribute('src', `${icons}/folder_type_src_opened.svg`)
  await expect(explorerIcon(page, 'main.js')).toHaveAttribute('src', `${icons}/file_type_js.svg`)
}
async function expectTabIcons(page: Page) {
  await openFile(page, 'README.md')
  await openFile(page, 'src/main.js')
  await openFile(page, 'index.html')
  await expect(tabIcon(page, 'README.md')).toHaveAttribute('src', `${icons}/file_type_markdown.svg`)
  await expect(tabIcon(page, 'main.js')).toHaveAttribute('src', `${icons}/file_type_js.svg`)
  await expect(tabIcon(page, 'index.html')).toHaveAttribute('src', `${icons}/file_type_html.svg`)
}
test('host and guest show type-specific file icons in the explorer and tabs, also after a reload', async ({ browser }) => {
  const files = { 'README.md': '# Shared project\n', 'src/main.js': 'console.log("Hello")\n', 'index.html': '<!doctype html>\n' }
  const owner = await host(browser, { files })
  const guest = await join(browser, owner.invitation, 'Guest')
  try {
    for (const page of [owner.page, guest]) {
      await expectTypeIcons(page)
      await expectTabIcons(page)
    }
    await owner.page.reload(); await joined(owner.page)
    await expectTypeIcons(owner.page)
    await expectTabIcons(owner.page)
  } finally {
    await guest.context().close(); await owner.context.close()
  }
})
