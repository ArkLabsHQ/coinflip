(() => {
  const { base, api } = document.currentScript.dataset
  const root = new URL(decodeURIComponent(base), location.href).pathname.replace(/\/$/, '')
  const path = location.pathname.replace(/\/$/, '')
  const pool = path === root + '/pool'
  if (path !== root && !pool) return

  const requests = new Map()
  const expires = performance.now() + 3000
  const apiRoot = decodeURIComponent(api).replace(/\/$/, '')
  const start = url => {
    const signal = AbortSignal.timeout(8000)
    const result = fetch(url, { cache: 'no-store', signal }).catch(() => undefined)
    requests.set(url, { expires, result })
  }
  window.coinflipInitial = requests
  const beacon = apiRoot + '/api/beacon'
  start(beacon)
  if (pool) start(beacon + '/activity')
  const receipt = /^#receipt\/([a-f0-9]{64})$/i.exec(location.hash)
  setTimeout(() => { delete window.coinflipInitial }, 3000)
  try {
    // Start the returning wallet's public config before its module downloads.
    if (localStorage.getItem('wallet_pubkey')) start(apiRoot + '/api/network')
    else if (!pool && receipt) start(beacon + '/receipts/' + receipt[1].toLowerCase())
  } catch { /* Leave the lookup to the app when storage is disabled. */ }
})()
