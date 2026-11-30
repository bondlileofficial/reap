import { useState, useSyncExternalStore } from 'react'
import { createInstallController } from './lib/installController'

const installController = createInstallController(window)

export default function InstallApp() {
  const status = useSyncExternalStore(installController.subscribe, installController.getSnapshot)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const isAppleMobile = /iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

  async function install() {
    setBusy(true)
    setMessage('')
    try {
      const choice = await installController.install()
      if (choice.outcome === 'dismissed') setMessage('Installation was cancelled. Use your browser menu to install Reap later.')
    } catch (error) {
      setMessage(typeof error?.message === 'string' ? error.message : 'Unable to open the install prompt. Use your browser menu to install Reap.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="settings-section">
      <div className="settings-heading">
        <p className="eyebrow">Reap app</p>
        <h2>Install Reap</h2>
        <p>Install Reap on your device for quick access. An internet connection is required.</p>
      </div>
      {status === 'installed' ? (
        <p className="auth-notice" role="status">Reap is installed on this device.</p>
      ) : status === 'available' ? (
        <button className="primary-button" type="button" onClick={install} disabled={busy}>
          {busy ? 'Opening…' : 'Install app'}
        </button>
      ) : isAppleMobile ? (
        <p className="preview-modal-note">On iPhone or iPad, open this site in Safari, tap Share, then choose Add to Home Screen.</p>
      ) : (
        <p className="preview-modal-note">Open your browser menu and choose Install app or Add to Home screen, if available. On a computer, look for the install icon in the address bar.</p>
      )}
      {message && <p className="auth-error" role="status">{message}</p>}
    </div>
  )
}
