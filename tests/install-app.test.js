import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { createInstallController } from '../src/lib/installController.js'

function browser(standalone = false) {
  const target = new EventTarget()
  target.matchMedia = () => ({ matches: standalone })
  target.navigator = {}
  return target
}

test('install controller captures and consumes the prompt, including dismissal and installed state', async () => {
  const target = browser()
  const controller = createInstallController(target)
  let changes = 0
  const unsubscribe = controller.subscribe(() => changes++)
  assert.equal(controller.getSnapshot(), 'unavailable')
  await assert.rejects(controller.install(), /unavailable/)
  const prompt = new Event('beforeinstallprompt', { cancelable: true })
  prompt.prompt = async () => {}
  prompt.userChoice = Promise.resolve({ outcome: 'dismissed' })
  target.dispatchEvent(prompt)
  assert.equal(prompt.defaultPrevented, true)
  assert.equal(controller.getSnapshot(), 'available')
  assert.equal((await controller.install()).outcome, 'dismissed')
  assert.equal(controller.getSnapshot(), 'unavailable')
  await assert.rejects(controller.install(), /unavailable/)
  target.dispatchEvent(new Event('appinstalled'))
  assert.equal(controller.getSnapshot(), 'installed')
  unsubscribe()
  assert.equal(changes, 3)
  assert.equal(createInstallController(browser(true)).getSnapshot(), 'installed')
})

test('install errors propagate and the one-use prompt cannot be reused', async () => {
  const target = browser()
  const controller = createInstallController(target)
  const prompt = new Event('beforeinstallprompt', { cancelable: true })
  prompt.prompt = async () => { throw new Error('Install failed') }
  target.dispatchEvent(prompt)
  await assert.rejects(controller.install(), /Install failed/)
  assert.equal(controller.getSnapshot(), 'unavailable')
})

test('manifest icons have required dimensions and install metadata', async () => {
  const manifest = JSON.parse(await readFile(new URL('../public/manifest.webmanifest', import.meta.url)))
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.start_url, '/')
  assert.deepEqual(manifest.icons.map((icon) => [icon.sizes, icon.purpose]), [
    ['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable'],
  ])
  for (const icon of manifest.icons) {
    const png = await readFile(new URL(`../public${icon.src}`, import.meta.url))
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    const [width, height] = icon.sizes.split('x').map(Number)
    assert.equal(png.readUInt32BE(16), width)
    assert.equal(png.readUInt32BE(20), height)
  }
})

test('service worker uses network responses and only shows offline fallback on navigation failure', async () => {
  const handlers = {}
  const self = {
    addEventListener: (name, handler) => { handlers[name] = handler },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  }
  const fetch = async () => { throw new Error('offline') }
  vm.runInNewContext(await readFile(new URL('../public/service-worker.js', import.meta.url), 'utf8'), { self, fetch, Response })
  let response
  handlers.fetch({ request: { mode: 'cors' }, respondWith: () => { throw new Error('Unexpected interception') } })
  handlers.fetch({ request: { mode: 'navigate' }, respondWith: (value) => { response = value } })
  const result = await response
  assert.equal(result.status, 503)
  const body = await result.text()
  assert.match(body, /mobile data/)
  assert.match(body, /https:\/\/reapnow\.netlify\.app\//)
  assert.equal(result.headers.get('Cache-Control'), 'no-store')
})
