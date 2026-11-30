import test from 'node:test'
import assert from 'node:assert/strict'
import { createChatAttachmentHandler } from '../supabase/functions/chat-attachment-urls/handler.js'

const path = '10000000-0000-0000-0000-000000000001'

test('attachment function authenticates and authorizes before signing private links', async () => {
  let allowed = true
  let validUser = true
  let signedCount = 0
  let requestAuthorization = ''
  const createClient = (_url, key, options) => {
    if (key === 'anon-key') {
      requestAuthorization = options.global.headers.Authorization
      return {
        auth: { getUser: async (token) => {
          assert.equal(token, 'user-token')
          return { data: { user: validUser ? { id: 'user' } : null }, error: null }
        } },
        rpc: async (_name, args) => ({ data: allowed && args.p_path === path, error: null }),
      }
    }
    assert.equal(key, 'service-key')
    return {
      storage: { from: () => ({ createSignedUrl: async (name) => {
        signedCount++
        return { data: { signedUrl: `https://example.test/${name}` }, error: null }
      } }) },
    }
  }
  const handler = createChatAttachmentHandler({
    createClient,
    env: { get: (name) => ({ SUPABASE_URL: 'https://example.test', SUPABASE_ANON_KEY: 'anon-key', SUPABASE_SERVICE_ROLE_KEY: 'service-key' })[name] },
  })
  const request = (body, authorization = 'Bearer user-token') => new Request('https://example.test', {
    method: 'POST',
    headers: authorization ? { Authorization: authorization, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal((await handler(request({ paths: [path] }, ''))).status, 401)
  assert.equal((await handler(request({ paths: ['not-a-uuid'] }))).status, 400)
  validUser = false
  assert.equal((await handler(request({ paths: [path] }))).status, 401)
  validUser = true
  allowed = false
  assert.equal((await handler(request({ paths: [path] }))).status, 403)
  assert.equal(signedCount, 0)
  allowed = true
  const response = await handler(request({ paths: [path] }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { urls: [`https://example.test/${path}`] })
  assert.equal(requestAuthorization, 'Bearer user-token')
  assert.equal(signedCount, 1)
})
