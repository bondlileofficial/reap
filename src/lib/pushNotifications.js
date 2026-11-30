import { supabase } from './supabase'

function applicationKey(value) {
  const padding = '='.repeat((4 - value.length % 4) % 4)
  const decoded = atob((value + padding).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0))
}

export function pushSupported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
}

export async function enablePushNotifications() {
  if (!pushSupported()) throw new Error('Push notifications are not supported on this device.')
  const permission = await window.Notification.requestPermission()
  if (permission !== 'granted') throw new Error('Notification permission was not granted.')
  const response = await fetch('/.netlify/functions/push-config', { cache: 'no-store' })
  if (!response.ok) throw new Error('Push notifications are not configured. Please try again later.')
  const { publicKey } = await response.json()
  if (typeof publicKey !== 'string' || !publicKey) throw new Error('Invalid push notification configuration.')
  const registration = await navigator.serviceWorker.register('/service-worker.js')
  await navigator.serviceWorker.ready
  let subscription = await registration.pushManager.getSubscription()
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: applicationKey(publicKey) })
  }
  const data = subscription.toJSON()
  if (!data.endpoint || !data.keys?.p256dh || !data.keys?.auth) throw new Error('Could not read the device subscription.')
  const { error } = await supabase.rpc('register_push_subscription', {
    p_endpoint: data.endpoint, p_p256dh: data.keys.p256dh, p_auth: data.keys.auth,
  })
  if (error) throw error
}

export async function disablePushNotifications() {
  if (!pushSupported()) throw new Error('Push notifications are not supported on this device.')
  const registration = await navigator.serviceWorker.getRegistration('/')
  if (!registration) return
  const subscription = await registration.pushManager.getSubscription()
  if (!subscription) return
  const { error } = await supabase.rpc('unregister_push_subscription', { p_endpoint: subscription.endpoint })
  if (error) throw error
  if (!await subscription.unsubscribe()) throw new Error('The device could not disable notifications.')
}

export async function deviceHasPushSubscription() {
  if (!pushSupported()) return false
  const registration = await navigator.serviceWorker.getRegistration('/')
  const subscription = registration && await registration.pushManager.getSubscription()
  if (!subscription) return false
  const { data, error } = await supabase.rpc('has_push_subscription', { p_endpoint: subscription.endpoint })
  if (error) throw error
  return data === true
}
