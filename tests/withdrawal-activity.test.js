import test from 'node:test'
import assert from 'node:assert/strict'
import { pendingWithdrawals, withdrawalActivity } from '../src/lib/withdrawalActivity.js'

test('withdrawal activity includes every status while only open requests are reserved', () => {
  const requests = ['pending', 'processing', 'paid', 'rejected'].map((status, index) => ({
    id: String(index), status, amount_usd: '2.00', created_at: '2026-12-29T10:00:00Z',
  }))
  assert.deepEqual(pendingWithdrawals(requests).map((request) => request.status), ['pending', 'processing'])
  assert.deepEqual(withdrawalActivity(requests).map((item) => item.status), ['Pending', 'Processing', 'Paid', 'Rejected'])
  assert.deepEqual(withdrawalActivity(requests)[0], {
    id: 'withdrawal:0', type: 'Withdrawal', amount: 2, status: 'Pending', createdAt: '2026-12-29T10:00:00Z',
  })
})