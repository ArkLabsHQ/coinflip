import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { schnorr } from '@noble/curves/secp256k1.js'
import { chromium } from 'playwright-core'

// Exercise the actual production chunks with a disposable wallet. Intercept
// everything, including the first SDK request. No running stack is needed.
const origin = 'http://127.0.0.1:49113'
const operatorUrl = 'http://127.0.0.1:37770'
const browser = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
try {
  const page = await browser.newPage({ serviceWorkers: 'block' })
  const key = randomBytes(32)
  await page.addInitScript(([privateKey, publicKey]) => {
    localStorage.setItem('wallet_privkey', privateKey)
    localStorage.setItem('wallet_pubkey', publicKey)
  }, [key.toString('hex'), Buffer.from(schnorr.getPublicKey(key)).toString('hex')])
  const started = Promise.withResolvers()
  let configs = 0
  page.on('pageerror', started.reject)
  page.on('console', message => {
    if (message.type() === 'error' && message.text().includes('Failed to connect to Ark server')) {
      started.reject(new Error(message.text()))
    }
  })
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.href === operatorUrl + '/v1/info') {
      started.resolve()
      return route.abort()
    }
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/api/network') {
      configs++
      return route.fulfill({ json: { network: 'regtest', operatorUrl } })
    }
    if (url.pathname === '/api/beacon') return route.fulfill({ json: { status: 'unconfigured', descriptor: null, snapshot: null, recent: [] } })
    if (url.pathname === '/pool' || /^\/assets\/[\w.-]+$/.test(url.pathname)) {
      const file = url.pathname === '/pool' ? '/index.html' : url.pathname
      return route.fulfill({ path: fileURLToPath(new URL('../dist' + file, import.meta.url)) })
    }
    return route.abort()
  })
  const deadline = setTimeout(() => started.reject(new Error('Wallet did not reach the operator')), 15_000)
  try {
    await Promise.all([page.goto(origin + '/pool', { waitUntil: 'domcontentloaded' }), started.promise])
    assert.equal(configs, 1)
  } finally { clearTimeout(deadline) }
} finally {
  await browser.close()
}
