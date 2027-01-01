import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { AuthUser } from '../src/lib/auth'

const sandboxInfo = {
  id: 'live',
  status: { state: 'Running' },
  metadata: { 'sandbox.owner_id': 'owner' },
  entrypoint: ['sleep'],
  createdAt: '2026-01-01T00:00:00Z',
  expiresAt: '2026-01-01T01:00:00Z',
}

// Stands in for opensandbox-server, so the SDK's real error mapping is covered.
const upstream = createServer((req, res) => {
  const id = req.url?.split('/').pop()
  const [status, body] =
    id === 'live'
      ? [200, sandboxInfo]
      : id === 'gone'
        ? [404, { code: 'SANDBOX_NOT_FOUND', message: 'Sandbox gone not found' }]
        : [500, { code: 'INTERNAL_ERROR', message: 'upstream failure' }]
  res.writeHead(status as number, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
})

let request: (path: string, sub?: string, method?: string) => Promise<Response>

before(async () => {
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  process.env.OPENSANDBOX_URL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  const { default: sandboxes } = await import('../src/routes/sandboxes')
  request = async (path, sub = '_service', method = 'GET') => {
    const app = new OpenAPIHono<{ Variables: { user: AuthUser } }>()
    app.use('*', async (c, next) => {
      c.set('user', { sub } as AuthUser)
      await next()
    })
    app.route('/', sandboxes)
    return app.request(path, { method })
  }
})

after(() => {
  upstream.closeAllConnections()
  upstream.close()
})

test('a sandbox that no longer exists is a 404', async () => {
  assert.equal((await request('/gone')).status, 404)
  assert.equal((await request('/gone', 'owner')).status, 404)
  assert.equal((await request('/gone', '_service', 'DELETE')).status, 404)
})

test('an upstream failure stays a 500, so callers keep their record', async () => {
  assert.equal((await request('/broken')).status, 500)
})

test('an existing sandbox is visible to its owner and to services only', async () => {
  assert.equal((await request('/live')).status, 200)
  assert.equal((await request('/live', 'owner')).status, 200)
  assert.equal((await request('/live', 'someone-else')).status, 404)
})
