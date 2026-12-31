import { defineConfig } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { devPort, port } from './ports.ts'
// Not the default folder: that one belongs to whoever works on this checkout.
// Workers load this file too and must not create folders of their own.
const folder = process.env.TEST_DEV_FOLDER ??= mkdtempSync(join(tmpdir(), 'collaboration-dev-'))
export default defineConfig({
  testDir: './test', workers: 1, retries: 0, timeout: 30_000,
  use: { baseURL: `http://127.0.0.1:${port}`, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'firefox-cursor-alignment', grep: /remote cursor aligns with rendered text/, use: { browserName: 'firefox' } },
  ],
  webServer: [
    { command: 'npm start', cwd: '../..', env: { PORT: String(port) }, url: `http://127.0.0.1:${port}`, reuseExistingServer: false },
    { command: `npm run dev -- "--folder=${folder}"`, cwd: '../..', env: { PORT: String(devPort) }, url: `http://127.0.0.1:${devPort}`, reuseExistingServer: false },
  ],
})
