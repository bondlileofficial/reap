export async function handler() {
  const publicKey = process.env.VAPID_PUBLIC_KEY
  if (!publicKey) {
    console.error('Push notifications are not configured.')
    return { statusCode: 503, body: JSON.stringify({ error: 'Push notifications are not configured.' }) }
  }
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify({ publicKey }),
  }
}
