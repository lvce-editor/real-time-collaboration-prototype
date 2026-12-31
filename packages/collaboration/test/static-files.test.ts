import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { serveFile, setSecurityHeaders } from '../../server/src/static-files.ts'

test('only the built workbench is served', async t => {
  const server = createServer((request, response) => {
    setSecurityHeaders(response)
    serveFile(request, response).catch(() => { response.statusCode = 400; response.end() })
  }).listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(() => server.close())
  const { port } = server.address() as AddressInfo
  // fetch() would resolve the dots itself.
  const status = (path: string, method = 'GET') => new Promise<number>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, method }, async response => {
      let body = ''
      for await (const chunk of response) body += chunk
      assert.equal(response.headers['x-content-type-options'], 'nosniff')
      // Without details of the file system.
      if (response.statusCode === 404) assert.deepEqual([body, response.headers['content-type']], ['Not found', 'text/plain; charset=utf-8'], path)
      resolve(response.statusCode!)
    }).on('error', reject).end()
  })
  for (const path of ['/package.json', '/extension/extension.json', '/6803dac/../../../package.json', '/6803dac/..%2f..%2f..%2fpackage.json', '/6803dac/%2e%2e/%2e%2e/%2e%2e/package.json', '/6803dac/..%5c..%5c..%5cpackage.json', '/6803dac/missing.js', '/6803dac/missing/deep.js', '/6803dac/', '/transport-worker.js', '/remote/etc/passwd', '/api/anything']) assert.equal(await status(path), 404, path)
  assert.equal(await status('/', 'POST'), 404)
  assert.equal(await status('/6803dac/%'), 400)
})
