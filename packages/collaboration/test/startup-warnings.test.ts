import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Runs the same node command as the root package.json script, without npm in between,
// so the child can be stopped reliably on every platform.
const rootDirectory = new URL('../../../', import.meta.url)

const getNodeArguments = (script: string): string[] => {
  const command = script.split('&&').at(-1)!.trim().split(/\s+/)
  assert.equal(command[0], 'node', `expected a node command, got: ${script}`)
  return command.slice(1)
}

const getFreePort = async (): Promise<number> => {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  probe.close()
  await once(probe, 'close')
  return port
}

const startWithoutWarnings = async (scriptName: string) => {
  const { scripts } = JSON.parse(await readFile(new URL('package.json', rootDirectory), 'utf8'))
  const port = await getFreePort()
  // Not the default folder: that one belongs to whoever works on this checkout.
  const folder = await mkdtemp(join(tmpdir(), 'collaboration-dev-'))
  const child = spawn(process.execPath, [...getNodeArguments(scripts[scriptName]), `--folder=${folder}`], {
    cwd: rootDirectory,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const exited = once(child, 'exit')
  try {
    const deadline = Date.now() + 60_000
    while (!stdout.includes('[server] listening')) {
      if (child.exitCode !== null || Date.now() > deadline) {
        throw new Error(`${scriptName} did not start. stdout: ${stdout}\nstderr: ${stderr}`)
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return { stderr }
  } finally {
    child.kill('SIGKILL')
    await exited
    await rm(folder, { recursive: true, force: true, maxRetries: 5 })
  }
}

for (const scriptName of ['start', 'dev']) {
  test(`npm run ${scriptName} starts without the Node localStorage experimental warning`, async () => {
    const { stderr } = await startWithoutWarnings(scriptName)
    assert.doesNotMatch(stderr, /localStorage|ExperimentalWarning/)
  })
}
