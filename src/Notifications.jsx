import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from './lib/supabase'
import { deviceHasPushSubscription, disablePushNotifications, enablePushNotifications, pushSupported } from './lib/pushNotifications'

function messageOf(error) {
  return typeof error?.message === 'string' ? error.message : 'Could not load notifications.'
}

export default function Notifications({ userId, onNavigate, icon }) {
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState([])
  const [unread, setUnread] = useState(0)
  const [unreadMessages, setUnreadMessages] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [pushNotice, setPushNotice] = useState('')
  const pushEnabled = useRef(false)
  const alertsDisabled = useRef(true)
  const previous = useRef(null)
  const inFlight = useRef(false)
  const refreshPending = useRef(false)
  const mounted = useRef(true)

  const refresh = useCallback(async () => {
    if (!supabase || !userId) return
    if (inFlight.current) {
      refreshPending.current = true
      return
    }
    inFlight.current = true
    try {
      const [list, otherCount, messageCount] = await Promise.all([
        supabase.from('notifications').select('id, kind, title, body, customer_id, created_at, read_at')
          .eq('user_id', userId).order('created_at', { ascending: false }).order('id', { ascending: false }).limit(100),
        supabase.from('notifications').select('id', { count: 'exact', head: true })
          .eq('user_id', userId).is('read_at', null).not('kind', 'in', '(support_message,community_message)'),
        supabase.from('notifications').select('id', { count: 'exact', head: true })
          .eq('user_id', userId).is('read_at', null).in('kind', ['support_message', 'community_message']),
      ])
      if (list.error) throw list.error
      if (otherCount.error) throw otherCount.error
      if (messageCount.error) throw messageCount.error
      if (!mounted.current) return
      const { data: deliveries, error: deliveryError } = await supabase.rpc('pending_chat_deliveries')
      if (deliveryError) throw deliveryError
      if (!mounted.current) return
      if (deliveries.length > 0) {
        const { error: ackError } = await supabase.rpc('acknowledge_chat_delivery', {
          p_message_ids: deliveries.map((item) => item.message_id),
        })
        if (ackError) throw ackError
        if (deliveries.length === 100) refreshPending.current = true
      }
      const rows = list.data ?? []
      setError('')
      if (!pushEnabled.current && !alertsDisabled.current && previous.current && typeof window.Notification === 'function' && window.Notification.permission === 'granted') {
        for (const item of rows) {
          if (!item.read_at && !previous.current.has(item.id)) {
            try {
              const notification = new window.Notification(item.title, { body: 'Open Reap to view your notification.', tag: item.id })
              notification.onclick = () => { window.focus(); setOpen(true); notification.close() }
            } catch (notificationError) {
              console.error('Browser notification could not be displayed.', notificationError)
              setError('Browser notifications could not be displayed. Your in-app notifications are still available.')
            }
          }
        }
      }
      if (!previous.current) previous.current = new Set()
      for (const item of rows) previous.current.add(item.id)
      setItems(rows)
      setUnread((otherCount.count ?? 0) + (messageCount.count ?? 0))
      setUnreadMessages(messageCount.count ?? 0)
    } finally {
      inFlight.current = false
      if (refreshPending.current && mounted.current) {
        refreshPending.current = false
        window.dispatchEvent(new Event('reap:notifications-changed'))
      }
    }
  }, [userId])

  useEffect(() => {
    mounted.current = true
    async function poll() {
      try {
        await refresh()
      } catch (requestError) {
        if (mounted.current) setError(messageOf(requestError))
      }
    }
    poll()
    const timer = window.setInterval(poll, 10000)
    const visible = () => { if (document.visibilityState === 'visible') poll() }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('reap:notifications-changed', poll)
    return () => {
      mounted.current = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('reap:notifications-changed', poll)
    }
  }, [refresh])

  useEffect(() => {
    let active = true
    pushEnabled.current = false
    alertsDisabled.current = true
    previous.current = null
    if (supabase && userId) {
      Promise.resolve().then(async () => {
        const disabled = localStorage.getItem(`reap.push-disabled:${userId}`) === 'true'
        const enabled = await deviceHasPushSubscription()
        if (active) {
          alertsDisabled.current = disabled
          pushEnabled.current = enabled
        }
      }).catch((requestError) => {
        if (active) setError(messageOf(requestError))
      })
    }
    return () => { active = false }
  }, [userId])

  async function changePushNotifications(enabled) {
    setError('')
    setPushNotice('')
    setBusy(true)
    try {
      if (enabled) {
        await enablePushNotifications()
        pushEnabled.current = true
        localStorage.removeItem(`reap.push-disabled:${userId}`)
        alertsDisabled.current = false
        setPushNotice('Device notifications enabled. They can arrive even after you sign out.')
      } else {
        await disablePushNotifications()
        pushEnabled.current = false
        alertsDisabled.current = true
        localStorage.setItem(`reap.push-disabled:${userId}`, 'true')
        setPushNotice('Device notifications disabled on this device.')
      }
    } catch (requestError) {
      setError(messageOf(requestError))
    } finally {
      setBusy(false)
    }
  }

  async function markRead(item) {
    setBusy(true)
    setError('')
    try {
      if (!item.read_at && item.kind !== 'support_message' && item.kind !== 'community_message') {
        const { error: requestError } = await supabase.rpc('mark_notification_read', { p_id: item.id })
        if (requestError) throw requestError
      }
      setOpen(false)
      onNavigate(item)
      await refresh()
    } catch (requestError) {
      setError(messageOf(requestError))
    } finally {
      setBusy(false)
    }
  }

  async function markAllRead() {
    setBusy(true)
    setError('')
    try {
      const { error: requestError } = await supabase.rpc('mark_all_notifications_read')
      if (requestError) throw requestError
      await refresh()
    } catch (requestError) {
      setError(messageOf(requestError))
    } finally {
      setBusy(false)
    }
  }

  if (!supabase || !userId) {
    return <button className="icon-button" aria-label="Notifications unavailable in preview" disabled>{icon}</button>
  }

  return (
    <div className="notification-wrapper">
      <button className="icon-button" type="button" aria-label={`Notifications, ${unreadMessages} unread messages${unread > unreadMessages ? `, ${unread - unreadMessages} other unread notifications` : ''}`}
        aria-expanded={open} aria-controls="notification-panel" onClick={() => setOpen((value) => !value)}>
        {icon}
        {unreadMessages > 0 && <span className="notification-badge" aria-hidden="true">{unreadMessages > 99 ? '99+' : unreadMessages}</span>}
      </button>
      {open && (
        <section id="notification-panel" className="notification-panel" aria-label="Notifications">
          <div className="notification-heading">
            <h2>Notifications</h2>
            <button type="button" className="auth-link" onClick={() => setOpen(false)} aria-label="Close notifications">Close</button>
          </div>
          <p className="notification-note">{unreadMessages} unread {unreadMessages === 1 ? 'message' : 'messages'}; {unread - unreadMessages} other unread notifications.</p>
          {pushSupported() ? (
            <>
              <p className="notification-note">Device notifications can arrive while Reap is closed and after you sign out. Enable them separately on each device.</p>
              <button className="secondary-button" type="button" disabled={busy} onClick={() => changePushNotifications(true)}>Enable device notifications</button>
              <button className="auth-link notification-mark-all" type="button" disabled={busy} onClick={() => changePushNotifications(false)}>Disable on this device</button>
            </>
          ) : <p className="notification-note">Device notifications are unavailable here. On iPhone or iPad, install Reap to your Home Screen first. The in-app bell still works.</p>}
          {pushNotice && <p className="auth-notice" role="status">{pushNotice}</p>}
          {error && <p className="auth-error" role="alert">{error}</p>}
          {unread > 0 && <button type="button" className="auth-link notification-mark-all" disabled={busy} onClick={markAllRead}>Mark all as read</button>}
          <div className="notification-list">
            {items.map((item) => (
              <button key={item.id} type="button" disabled={busy} className={item.read_at ? 'notification-item' : 'notification-item unread'} onClick={() => markRead(item)}>
                <strong>{item.title}</strong>
                <span>{item.body}</span>
                <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString()}</time>
              </button>
            ))}
            {items.length === 0 && <p className="notification-note">No notifications yet.</p>}
          </div>
          {items.length === 100 && <p className="notification-note">Showing the latest 100 notifications.</p>}
        </section>
      )}
      {!open && error && <span className="notification-error" role="status">Notifications unavailable</span>}
    </div>
  )
}
