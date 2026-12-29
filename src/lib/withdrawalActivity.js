export function pendingWithdrawals(requests) {
  return requests.filter((request) => ['pending', 'processing'].includes(request.status))
}

export function withdrawalActivity(requests) {
  return requests.map((request) => ({
    id: `withdrawal:${request.id}`,
    type: 'Withdrawal',
    amount: Number(request.amount_usd),
    status: request.status[0].toUpperCase() + request.status.slice(1),
    createdAt: request.created_at,
  }))
}