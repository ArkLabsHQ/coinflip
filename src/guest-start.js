(() => {
  const { base, api, site, defaultPool } = document.currentScript.dataset
  const root = new URL(decodeURIComponent(base), location.href).pathname.replace(/\/$/, '')
  const path = location.pathname.replace(/\/$/, '')
  const lane = path.startsWith(root + '/') ? /^\/lanes\/[a-z][a-z0-9-]{0,23}(?=\/|$)/.exec(path.slice(root.length))?.[0] || '' : ''
  const pool = path === root + lane + '/pool'
  if (path !== root + lane && !pool) return

  const requests = new Map()
  const expires = performance.now() + 3000
  const start = suffix => {
    const url = decodeURIComponent(api) + lane + '/api/beacon' + suffix
    const signal = AbortSignal.timeout(8000)
    const result = fetch(url, { cache: 'no-store', signal }).catch(() => undefined)
    requests.set(url, { expires, result })
  }
  window.coinflipInitial = requests
  start('')
  if (pool && (location.hostname !== site || !lane || lane === '/lanes/' + defaultPool)) start('/activity')
  const receipt = /^#receipt\/([a-f0-9]{64})$/i.exec(location.hash)
  setTimeout(() => { delete window.coinflipInitial }, 3000)
  if (!pool && receipt) {
    try {
      if (!localStorage.getItem('wallet_pubkey')) start('/receipts/' + receipt[1].toLowerCase())
    } catch { /* Leave the lookup to the app when storage is disabled. */ }
  }
})()
