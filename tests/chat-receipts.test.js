import test from 'node:test'
import assert from 'node:assert/strict'
import { receiptPresentation } from '../src/lib/chatReceipts.js'

test('message indicators represent aggregate recipient status', () => {
  assert.deepEqual(receiptPresentation(undefined), { text: '…', label: 'Loading receipt', read: false })
  assert.deepEqual(receiptPresentation(null), { text: 'Receipt unavailable', label: 'Receipt unavailable for an older message', read: false })
  assert.deepEqual(receiptPresentation({ recipient_count: 0, delivered_count: 0, read_count: 0 }), { text: '✓', label: 'Sent', read: false })
  assert.deepEqual(receiptPresentation({ recipient_count: 3, delivered_count: 2, read_count: 1 }), { text: '✓', label: 'Sent', read: false })
  assert.deepEqual(receiptPresentation({ recipient_count: 3, delivered_count: 3, read_count: 2 }), { text: '✓✓', label: 'Delivered to all recipients', read: false })
  assert.deepEqual(receiptPresentation({ recipient_count: 3, delivered_count: 3, read_count: 3 }), { text: '✓✓', label: 'Read by all recipients', read: true })
})
