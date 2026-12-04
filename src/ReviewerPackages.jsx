import { useEffect, useState } from 'react'
import { supabase } from './lib/supabase'

const emptyForm = () => ({ id: null, amount: '', tasks: '', reward: '', term: '365' })

export default function ReviewerPackages({ onChange }) {
  const [packages, setPackages] = useState([])
  const [form, setForm] = useState(emptyForm)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function loadPackages() {
    const { data, error: requestError } = await supabase.from('plans')
      .select('id, amount_usd, daily_task_limit, daily_reward_usd, term_days')
      .eq('active', true).eq('available_for_purchase', true).order('amount_usd')
    if (requestError) throw requestError
    setPackages(data ?? [])
  }

  useEffect(() => {
    let active = true
    supabase.from('plans').select('id, amount_usd, daily_task_limit, daily_reward_usd, term_days')
      .eq('active', true).eq('available_for_purchase', true).order('amount_usd')
      .then(({ data, error: requestError }) => {
        if (!active) return
        if (requestError) setError(requestError.message)
        else setPackages(data ?? [])
      })
    return () => { active = false }
  }, [])

  function change(field, value) { setForm((current) => ({ ...current, [field]: value })) }

  async function submit(event) {
    event.preventDefault()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const { error: requestError } = await supabase.rpc('save_reviewer_package', {
        p_id: form.id, p_amount: Number(form.amount), p_task_limit: Number(form.tasks),
        p_task_reward: Number(form.reward), p_term_days: Number(form.term),
      })
      if (requestError) throw requestError
      setForm(emptyForm())
      setNotice('Package saved. Earnings changes apply to future task completions.')
      onChange()
      await loadPackages()
    } catch (requestError) {
      setError(requestError.code === '23505' ? 'A package with this price already exists, including removed packages.' : requestError.message || 'Could not save package.')
    } finally { setBusy(false) }
  }

  async function remove(plan) {
    if (!window.confirm(`Remove the $${Number(plan.amount_usd)} package from sale? Existing purchases will remain active.`)) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const { error: requestError } = await supabase.rpc('remove_reviewer_package', { p_id: plan.id })
      if (requestError) throw requestError
      setForm(emptyForm())
      setNotice('Package removed from sale. Existing purchases remain active.')
      onChange()
      await loadPackages()
    } catch (requestError) {
      setError(requestError.message || 'Could not remove package.')
    } finally { setBusy(false) }
  }

  return <section className="ad-manager">
    <h2>Packages and task earnings</h2>
    <p>Changes to earnings affect future task completions, including existing purchases. Removing a package stops new purchases without ending existing ones.</p>
    {error && <p className="auth-error" role="alert">{error}</p>}
    {notice && <p className="auth-notice" role="status">{notice}</p>}
    <form className="ad-form" onSubmit={submit}>
      <label>Package price (USD)<input required type="number" min="0.01" step="0.01" value={form.amount} disabled={busy || Boolean(form.id)} onChange={(event) => change('amount', event.target.value)} /></label>
      <label>Tasks per day<input required type="number" min="1" max="10000" step="1" value={form.tasks} disabled={busy || Boolean(form.id)} onChange={(event) => change('tasks', event.target.value)} /></label>
      <label>Earnings per task (USD)<input required type="number" min="0.000001" max="999999" step="0.000001" value={form.reward} disabled={busy} onChange={(event) => change('reward', event.target.value)} /></label>
      <label>Term (days)<input required type="number" min="1" max="36500" step="1" value={form.term} disabled={busy || Boolean(form.id)} onChange={(event) => change('term', event.target.value)} /></label>
      <div className="ad-actions">
        <button className="primary-button" type="submit" disabled={busy}>{busy ? 'Saving…' : form.id ? 'Save earnings' : 'Add package'}</button>
        {form.id && <button className="secondary-button" type="button" disabled={busy} onClick={() => setForm(emptyForm())}>Cancel editing</button>}
      </div>
    </form>
    {!packages.length && <p className="review-empty">No packages available for purchase.</p>}
    {packages.map((plan) => <article className="ad-list-item" key={plan.id}>
      <strong>${Number(plan.amount_usd).toFixed(2)} package</strong>
      <p>{plan.daily_task_limit} tasks daily · ${Number(plan.daily_reward_usd).toFixed(2)} daily · {plan.term_days} days</p>
      <p>${(Number(plan.daily_reward_usd) / plan.daily_task_limit).toFixed(6)} per task</p>
      <div className="ad-actions">
        <button type="button" className="secondary-button" disabled={busy} onClick={() => { setError(''); setNotice(''); setForm({ id: plan.id, amount: String(plan.amount_usd), tasks: String(plan.daily_task_limit), reward: (Number(plan.daily_reward_usd) / plan.daily_task_limit).toFixed(6), term: String(plan.term_days) }) }}>Edit earnings</button>
        <button type="button" className="secondary-button" disabled={busy} onClick={() => remove(plan)}>Remove package</button>
      </div>
    </article>)}
  </section>
}