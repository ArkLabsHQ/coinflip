(() => {
  const { base, api, site, defaultPool } = document.currentScript.dataset
  const root = new URL(decodeURIComponent(base), location.href).pathname.replace(/\/$/, '')
  const path = location.pathname.replace(/\/$/, '')
  const lane = path.startsWith(root + '/') ? /^\/lanes\/[a-z][a-z0-9-]{0,23}(?=\/|$)/.exec(path.slice(root.length))?.[0] || '' : ''
  const pool = path === root + lane + '/pool'
  if (path !== root + lane && !pool) return

  const requests = new Map()
  const expires = performance.now() + 3000
  const apiRoot = decodeURIComponent(api).replace(/\/$/, '')
  const current = location.hostname !== site || !lane || lane === '/lanes/' + defaultPool
  const start = url => {
    const signal = AbortSignal.timeout(8000)
    const result = fetch(url, { cache: 'no-store', signal }).catch(() => undefined)
    requests.set(url, { expires, result })
  }
  window.coinflipInitial = requests
  const beacon = apiRoot + lane + '/api/beacon'
  start(beacon)
  if (pool && current) start(beacon + '/activity')
  const receipt = /^#receipt\/([a-f0-9]{64})$/i.exec(location.hash)
  setTimeout(() => { delete window.coinflipInitial }, 3000)
  try {
    // Start the returning wallet's public config before its module downloads.
    // Archived lanes always use the active deployment's network.
    if (localStorage.getItem('wallet_pubkey')) start(apiRoot + (current ? lane : '') + '/api/network')
    else if (!pool && receipt) start(beacon + '/receipts/' + receipt[1].toLowerCase())
  } catch { /* Leave the lookup to the app when storage is disabled. */ }
})()
