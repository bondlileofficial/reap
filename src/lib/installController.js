export function createInstallController(browser) {
  let promptEvent = null
  let installed = browser.matchMedia('(display-mode: standalone)').matches || browser.navigator.standalone === true
  let state = installed ? 'installed' : 'unavailable'
  const listeners = new Set()
  const notify = () => listeners.forEach((listener) => listener())
  const update = (value) => {
    state = value
    notify()
  }

  browser.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    if (installed) return
    promptEvent = event
    update('available')
  })
  browser.addEventListener('appinstalled', () => {
    installed = true
    promptEvent = null
    update('installed')
  })

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => state,
    async install() {
      if (!promptEvent) throw new Error('The install prompt is unavailable. Use your browser menu to install Reap.')
      const event = promptEvent
      promptEvent = null
      update('unavailable')
      await event.prompt()
      return event.userChoice
    },
  }
}
