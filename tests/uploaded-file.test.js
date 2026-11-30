import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchUploadedFile } from '../src/lib/uploadedFile.js'

test('uploaded files are fetched for preview without navigating to the storage URL', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const signal = new AbortController().signal
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://storage.example/file?token=private')
    assert.equal(options.signal, signal)
    return new Response('file contents', { headers: { 'Content-Type': 'application/pdf' } })
  }
  const file = await fetchUploadedFile('https://storage.example/file?token=private', signal)
  assert.equal(file.type, 'application/pdf')
  assert.equal(await file.text(), 'file contents')
})

test('uploaded file preview rejects failed requests and unsupported content', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async () => new Response('expired', { status: 403 })
  await assert.rejects(fetchUploadedFile('https://storage.example/file'), /Could not load/)
  globalThis.fetch = async () => new Response('<script></script>', { headers: { 'Content-Type': 'text/html' } })
  await assert.rejects(fetchUploadedFile('https://storage.example/file'), /cannot be previewed/)
})
