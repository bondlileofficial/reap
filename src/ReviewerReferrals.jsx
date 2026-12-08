import { useEffect, useState } from 'react'
import { supabase } from './lib/supabase'

export default function ReviewerReferrals() {
  const [users, setUsers] = useState([])
  const [search, setSearch] = useState('')
  const [selectedParents, setSelectedParents] = useState({})
  const [loading, setLoading] = useState(true)
  const [busyUserId, setBusyUserId] = useState('')
  const [bonusBusyUserId, setBonusBusyUserId] = useState('')
  const [freezeBusyUserId, setFreezeBusyUserId] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function loadUsers() {
    setLoading(true)
    setError('')
    try {
      const { data, error: requestError } = await supabase.rpc('list_reviewer_referral_users')
      if (requestError) throw requestError
      const nextUsers = data ?? []
      setUsers(nextUsers)
      setSelectedParents(Object.fromEntries(nextUsers.map((user) => [user.user_id, user.referred_by ?? ''])))
    } catch (requestError) {
      setError(requestError.message || 'Could not load user accounts.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(loadUsers, 0)
    return () => window.clearTimeout(timer)
  }, [])

  async function reassign(user) {
    const referrerId = selectedParents[user.user_id] || null
    if (referrerId === user.referred_by) return

    setBusyUserId(user.user_id)
    setError('')
    setNotice('')
    try {
      const { error: requestError } = await supabase.rpc('reassign_user_referrer', {
        p_user_id: user.user_id,
        p_referrer_id: referrerId,
      })
      if (requestError) throw requestError
      setNotice(`Referral assignment updated for ${user.display_name || user.email}.`)
      await loadUsers()
    } catch (requestError) {
      setError(requestError.message || 'Could not update the referral assignment.')
    } finally {
      setBusyUserId('')
    }
  }

  async function grantSurpriseCredit(user) {
    if (!window.confirm(`Give ${user.display_name || user.email} exactly $5.00?`)) return

    setBonusBusyUserId(user.user_id)
    setError('')
    setNotice('')
    try {
      const { error: requestError } = await supabase.rpc('grant_reviewer_surprise_credit', {
        p_user_id: user.user_id,
      })
      if (requestError) throw requestError
      setNotice(`A $5.00 surprise bonus was added to ${user.display_name || user.email}'s wallet.`)
      window.dispatchEvent(new Event('reap:notifications-changed'))
    } catch (requestError) {
      setError(requestError.message || 'Could not add the surprise bonus.')
    } finally {
      setBonusBusyUserId('')
    }
  }

  async function setAccountFrozen(user) {
    const frozen = !user.account_frozen
    const action = frozen ? 'freeze' : 'unfreeze'
    if (!window.confirm(`${frozen ? 'Freeze' : 'Unfreeze'} ${user.display_name || user.email}'s account?`)) return

    setFreezeBusyUserId(user.user_id)
    setError('')
    setNotice('')
    try {
      const { error: requestError } = await supabase.rpc('set_reviewer_account_frozen', {
        p_user_id: user.user_id,
        p_frozen: frozen,
      })
      if (requestError) throw requestError
      setNotice(`Account ${frozen ? 'frozen' : 'unfrozen'} for ${user.display_name || user.email}.`)
      await loadUsers()
    } catch (requestError) {
      setError(requestError.message || `Could not ${action} this account.`)
    } finally {
      setFreezeBusyUserId('')
    }
  }

  const normalizedSearch = search.trim().toLowerCase()
  const visibleUsers = users.filter((user) => [
    user.display_name,
    user.email,
    user.phone_number,
    user.referral_code,
    user.referrer_name,
    user.referrer_email,
    user.referrer_code,
  ].some((value) => String(value ?? '').toLowerCase().includes(normalizedSearch)))

  return (
    <section className="review-referrals ad-manager">
      <div className="ecocash-management-heading">
        <div>
          <p className="eyebrow">Referral administration</p>
          <h2>Users and referrers</h2>
          <p>Reassignment changes future referral attribution. Previously credited rewards are not moved; confirmed deposits can count toward a new referrer’s future weekly reward.</p>
        </div>
        <button className="secondary-button review-refresh" type="button" onClick={loadUsers} disabled={loading}>
          {loading ? 'Refreshing…' : 'Refresh users'}
        </button>
      </div>
      {error && <p className="auth-error" role="alert">{error}</p>}
      {notice && <p className="auth-notice" role="status">{notice}</p>}
      <label className="review-referrals-search">
        Search users
        <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Name, email, phone, or referral code" />
      </label>
      <div className="review-table-wrap">
        <table className="review-table review-referrals-table">
          <thead>
            <tr>
              <th>User</th>
              <th>Contact</th>
              <th>Referral code</th>
              <th>Current referrer</th>
              <th>Account</th>
              <th>Reassign to</th>
              <th>Action</th>
              <th>Wallet</th>
              <th>Access</th>
            </tr>
          </thead>
          <tbody>
            {visibleUsers.map((user) => {
              const busy = busyUserId === user.user_id
              const selectedReferrer = selectedParents[user.user_id] ?? user.referred_by ?? ''
              return (
                <tr key={user.user_id}>
                  <td><strong>{user.display_name || 'Name not provided'}</strong><span className="review-secondary">{user.email}</span></td>
                  <td>{user.phone_number || 'Not provided'}</td>
                  <td>{user.referral_code}</td>
                  <td>{user.referrer_name || (user.referred_by ? 'Name not provided' : 'No referrer')}<span className="review-secondary">{user.referrer_email || ''}</span></td>
                  <td><span className={user.account_frozen ? 'review-type withdrawal' : 'review-type'}>{user.account_frozen ? 'Frozen' : 'Active'}</span></td>
                  <td>
                    <select
                      aria-label={`New referrer for ${user.display_name || user.email}`}
                      value={selectedReferrer}
                      disabled={busy || loading}
                      onChange={(event) => setSelectedParents((current) => ({ ...current, [user.user_id]: event.target.value }))}
                    >
                      <option value="">No referrer</option>
                      {users.filter((candidate) => candidate.user_id !== user.user_id).map((candidate) => (
                        <option key={candidate.user_id} value={candidate.user_id}>
                          {candidate.display_name || candidate.email} ({candidate.referral_code})
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <button className="secondary-button" type="button" disabled={busy || loading || selectedReferrer === user.referred_by} onClick={() => reassign(user)}>
                      {busy ? 'Saving…' : 'Reassign'}
                    </button>
                  </td>
                  <td>
                    <button className="secondary-button" type="button" disabled={bonusBusyUserId === user.user_id || loading} onClick={() => grantSurpriseCredit(user)}>
                      {bonusBusyUserId === user.user_id ? 'Adding…' : 'Give $5 bonus'}
                    </button>
                  </td>
                  <td>
                    <button className="secondary-button" type="button" disabled={freezeBusyUserId === user.user_id || loading} onClick={() => setAccountFrozen(user)}>
                      {freezeBusyUserId === user.user_id ? 'Saving…' : user.account_frozen ? 'Unfreeze' : 'Freeze'}
                    </button>
                  </td>
                </tr>
              )
            })}
            {!loading && visibleUsers.length === 0 && <tr><td colSpan="9" className="review-empty">{users.length ? 'No users match this search.' : 'No user accounts found.'}</td></tr>}
          </tbody>
        </table>
      </div>
      <p className="review-referrals-count">Showing {visibleUsers.length} of {users.length} accounts</p>
    </section>
  )
}