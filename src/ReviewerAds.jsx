import { useCallback, useEffect, useState } from 'react'
import { supabase } from './lib/supabase'

const templates = {
  announcement: { title: 'Reap announcement', message: 'Share your announcement here.' },
  deposit_bonus: { title: 'Deposit bonus', message: 'A deposit bonus is available for a limited time.' },
}
const emptyForm = () => ({ id: null, kind: 'announcement', ...templates.announcement, start: '', end: '', rate: '', minimum: '5' })
const harareInput = (value) => new Date(new Date(value).getTime() + 2 * 60 * 60 * 1000).toISOString().slice(0, 16)
const harareTimestamp = (value) => new Date(`${value}:00+02:00`).toISOString()
const formatHarare = (value) => new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Harare', dateStyle: 'medium', timeStyle: 'short',
}).format(new Date(value))

export function ActiveAds({ onDeposit }) {
  const [ads, setAds] = useState([])
  const [dismissed, setDismissed] = useState([])
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    async function refresh() {
      const { data, error: requestError } = await supabase.rpc('list_active_ads')
      if (!active) return
      if (requestError) {
        setAds([])
        setError('Could not load announcements. Please refresh the page.')
      } else {
        setAds(data ?? [])
        setError('')
      }
    }
    refresh()
    const timer = window.setInterval(refresh, 30000)
    return () => { active = false; window.clearInterval(timer) }
  }, [])

  return (
    <>
      {error && <p className="auth-error" role="alert">{error}</p>}
      {ads.filter((ad) => !dismissed.includes(ad.id)).map((ad) => (
        <section className="promotion-card" aria-label="Announcement" key={ad.id}>
          <button className="promotion-close" type="button" aria-label="Close announcement" onClick={() => setDismissed((ids) => [...ids, ad.id])}>×</button>
          <p className="promotion-label">{ad.kind === 'deposit_bonus' ? 'Deposit bonus' : 'Announcement'}</p>
          <h2>{ad.title}</h2>
          <p className="ad-message">{ad.message}</p>
          {ad.kind === 'deposit_bonus' && <p>Get {Number(ad.bonus_percent)}% on deposits of at least ${Number(ad.minimum_deposit).toFixed(2)} approved during this offer. Existing deposit promotions take precedence. Bonuses round to the nearest cent and may round to zero.</p>}
          <p>Ends {formatHarare(ad.ends_at)} Zimbabwe time</p>
          {ad.kind === 'deposit_bonus' && <button className="primary-button" type="button" onClick={onDeposit}>Deposit now</button>}
        </section>
      ))}
    </>
  )
}

export function ReviewerAds() {
  const [ads, setAds] = useState([])
  const [form, setForm] = useState(emptyForm)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  const refresh = useCallback(async () => {
    const { data, error: requestError } = await supabase.rpc('list_reviewer_ads')
    if (requestError) throw requestError
    setAds(data ?? [])
  }, [])

  useEffect(() => {
    let active = true
    supabase.rpc('list_reviewer_ads').then(({ data, error: requestError }) => {
      if (!active) return
      if (requestError) setError(requestError.message)
      else setAds(data ?? [])
    })
    const timer = window.setInterval(() => setNow(Date.now()), 30000)
    return () => { active = false; window.clearInterval(timer) }
  }, [])

  function change(field, value) { setForm((current) => ({ ...current, [field]: value })) }

  async function submit(event) {
    event.preventDefault()
    setError('')
    setNotice('')
    setBusy(true)
    try {
      const { error: requestError } = await supabase.rpc('save_reviewer_ad', {
        p_id: form.id, p_title: form.title, p_message: form.message, p_kind: form.kind,
        p_starts_at: harareTimestamp(form.start), p_ends_at: harareTimestamp(form.end),
        p_bonus_percent: form.kind === 'deposit_bonus' ? Number(form.rate) : null,
        p_minimum_deposit: form.kind === 'deposit_bonus' ? Number(form.minimum) : null,
      })
      if (requestError) throw requestError
      setForm(emptyForm())
      setNotice('Ad saved. Changes apply only to future approvals.')
      await refresh()
    } catch (requestError) {
      setError(requestError.message || 'Could not save ad.')
    } finally { setBusy(false) }
  }

  async function cancel(id) {
    if (!window.confirm('Cancel this ad? Future deposit approvals will no longer receive its bonus.')) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const { error: requestError } = await supabase.rpc('cancel_reviewer_ad', { p_id: id })
      if (requestError) throw requestError
      setForm(emptyForm())
      setNotice('Ad cancelled.')
      await refresh()
    } catch (requestError) {
      setError(requestError.message || 'Could not cancel ad.')
    } finally { setBusy(false) }
  }

  return (
    <section className="ad-manager">
      <h2>Scheduled ads</h2>
      <p>Times are Zimbabwe time. Deposit bonuses apply only when deposits are approved during the offer, not when submitted. Existing offers take precedence. Bonuses are rounded to the nearest cent and may round to zero. Changes affect future approvals only; an active ad's start time cannot be changed.</p>
      {error && <p className="auth-error" role="alert">{error}</p>}
      {notice && <p className="auth-notice" role="status">{notice}</p>}
      <form className="ad-form" onSubmit={submit}>
        <label>Template
          <select value={form.kind} disabled={busy || Boolean(form.id)} onChange={(event) => {
            const kind = event.target.value
            setForm((current) => ({ ...current, kind, ...templates[kind] }))
          }}>
            <option value="announcement">Announcement</option>
            <option value="deposit_bonus">Deposit bonus</option>
          </select>
        </label>
        <label>Title<input required maxLength={100} value={form.title} onChange={(event) => change('title', event.target.value)} /></label>
        <label>Message<textarea required maxLength={1000} rows={3} value={form.message} onChange={(event) => change('message', event.target.value)} /></label>
        <label>Start (Zimbabwe time)<input required type="datetime-local" value={form.start} onChange={(event) => change('start', event.target.value)} /></label>
        <label>End (Zimbabwe time)<input required type="datetime-local" value={form.end} onChange={(event) => change('end', event.target.value)} /></label>
        {form.kind === 'deposit_bonus' && <>
          <label>Bonus percentage<input required type="number" min="0.01" max="100" step="0.01" value={form.rate} onChange={(event) => change('rate', event.target.value)} /></label>
          <label>Minimum deposit (USD)<input required type="number" min="5" step="0.01" value={form.minimum} onChange={(event) => change('minimum', event.target.value)} /></label>
        </>}
        <div className="ad-actions">
          <button className="primary-button" type="submit" disabled={busy}>{busy ? 'Saving…' : form.id ? 'Save changes' : 'Schedule ad'}</button>
          {form.id && <button className="secondary-button" type="button" onClick={() => setForm(emptyForm())}>Cancel editing</button>}
        </div>
      </form>
      {ads.map((ad) => {
        const editable = !ad.cancelled && new Date(ad.ends_at).getTime() > now
        return <article className="ad-list-item" key={ad.id}>
          <strong>{ad.title}</strong>
          <p>{ad.cancelled ? 'Cancelled' : editable ? 'Scheduled or active' : 'Ended'} · {formatHarare(ad.starts_at)} – {formatHarare(ad.ends_at)} Zimbabwe time</p>
          {ad.kind === 'deposit_bonus' && <p>{Number(ad.bonus_percent)}% · minimum ${Number(ad.minimum_deposit).toFixed(2)}</p>}
          {editable && <div className="ad-actions">
            <button type="button" className="secondary-button" disabled={busy} onClick={() => setForm({
              id: ad.id, title: ad.title, message: ad.message, kind: ad.kind,
              start: harareInput(ad.starts_at), end: harareInput(ad.ends_at),
              rate: ad.bonus_percent ?? '', minimum: ad.minimum_deposit ?? '5',
            })}>Edit</button>
            <button type="button" className="secondary-button" disabled={busy} onClick={() => cancel(ad.id)}>Cancel ad</button>
          </div>}
        </article>
      })}
    </section>
  )
}
