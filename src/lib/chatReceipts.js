export function receiptPresentation(receipt) {
  if (receipt === undefined) return { text: '…', label: 'Loading receipt', read: false }
  if (receipt === null) return { text: 'Receipt unavailable', label: 'Receipt unavailable for an older message', read: false }
  if (receipt.recipient_count > 0 && receipt.read_count === receipt.recipient_count) {
    return { text: '✓✓', label: 'Read by all recipients', read: true }
  }
  if (receipt.recipient_count > 0 && receipt.delivered_count === receipt.recipient_count) {
    return { text: '✓✓', label: 'Delivered to all recipients', read: false }
  }
  return { text: '✓', label: 'Sent', read: false }
}
