import { createClient } from '@supabase/supabase-js'
import webPush from 'web-push'

export const config = { schedule: '* * * * *' }

const allowedEndpoint = /^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9-]+\.push\.apple\.com)\/[^\s?#]+(?:\?[^\s#]*)?$/

export async function deliverPushBatch(db, push) {
  const reminders = await db.rpc('queue_watch_reminders')
  if (reminders.error) throw reminders.error
  const claimed = await db.rpc('claim_push_deliveries', { p_limit: 50 })
  if (claimed.error) throw claimed.error
  let failures = 0
  await Promise.all(claimed.data.map(async (delivery) => {
    let result = 'sent'
    try {
      if (!allowedEndpoint.test(delivery.endpoint)) throw new Error('Push endpoint is not allowed.')
      await push.sendNotification({
        endpoint: delivery.endpoint,
        keys: { p256dh: delivery.p256dh, auth: delivery.auth_key },
      }, JSON.stringify({
        title: delivery.kind === 'watch_reminder' ? 'Your tasks are ready' : 'New Reap notification',
        body: delivery.kind === 'watch_reminder' ? 'Your next video tasks are available. Open Reap to watch.' : 'Open Reap to view your notification.',
        id: delivery.notification_id,
      }), { TTL: delivery.kind === 'watch_reminder' ? 3600 : 86400, timeout: 10000 })
    } catch (error) {
      result = error.statusCode === 404 || error.statusCode === 410 ? 'expired' : 'retry'
      if (result === 'retry') {
        failures++
        console.error('Push delivery failed; retry scheduled.', error.statusCode || error.message)
      }
    }
    const finished = await db.rpc('finish_push_delivery', {
      p_id: delivery.delivery_id, p_lease: delivery.lease, p_result: result,
    })
    if (finished.error) throw finished.error
  }))
  if (failures) throw new Error(`${failures} push deliveries failed and were scheduled for retry.`)
  return { reminders: reminders.data, attempted: claimed.data.length }
}

export default async function sendPush() {
  const { VITE_SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: key, VAPID_PUBLIC_KEY: publicKey,
    VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: subject } = process.env
  if (!url || !key || !publicKey || !privateKey || !subject) {
    console.error('Push delivery is missing required server configuration.')
    return new Response('Push delivery is not configured.', { status: 500 })
  }
  webPush.setVapidDetails(subject, publicKey, privateKey)
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  return Response.json(await deliverPushBatch(db, webPush))
}
