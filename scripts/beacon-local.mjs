import { stack, checkProject, prepareBoarding } from './beacon-regtest.mjs'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const host = '127.0.0.1'
const local = port => `http://${host}:${port}`
const { ark, esplora, envFile: regtestEnv } = stack
const children = []
const cancellation = new AbortController()

const { values } = parseArgs({ options: {
  'api-port': { type: 'string' },
  'admin-port': { type: 'string' },
  port: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} })

const basePort = 49110
const seed = {
  name: 'Elastic Regtest',
  initialNavSats: '600000',
  beacon: {
    depositFeeBps: 50, withdrawalFeeBps: 75, games: 2, admissionProof: 1, atomicLiquidity: 1, drand: 'evmnet',
    directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1,
  },
}
const required = Number(seed.initialNavSats) + 6 * 330

async function response(url, options = {}, timeout = 8_000) {
  const result = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(timeout)]),
  })
  if (!result.ok) {
    const cause = result.status === 409 ? await result.json().catch(() => undefined) : undefined
    throw new Error(`${new URL(url).pathname} returned HTTP ${result.status}`, { cause })
  }
  return result
}

async function json(url, options, timeout) {
  return (await response(url, options, timeout)).json()
}

async function waitFor(label, read, timeout = 90_000) {
  const end = Date.now() + timeout
  let lastError
  do {
    cancellation.signal.throwIfAborted()
    try {
      const state = await read()
      if (state) return state
    } catch (error) { lastError = error }
    await pause(500, undefined, { signal: cancellation.signal })
  } while (Date.now() < end)
  throw new Error(`Timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ''}`)
}

function launch(name, args, extraEnv) {
  const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...extraEnv }, stdio: 'inherit', windowsHide: true })
  const done = new Promise(resolve => {
    child.once('error', error => resolve(`${name}: ${error.message}`))
    child.once('exit', (code, signal) => resolve(code === 0 ? undefined : `${name} exited with ${signal || code}`))
  })
  children.push(child)
  return done
}

async function regtest(args) {
  const result = await launch('Quicknet regtest', [join(root, 'scripts/regtest.mjs'), ...args, '--env', regtestEnv], stack.env)
  if (result) throw new Error(result)
}

async function verifyRegtest() {
  let info
  try { info = await json(`${ark}/v1/info`) }
  catch (error) {
    if (error.cause?.code !== 'ECONNREFUSED') throw error
    await regtest(['start'])
    info = await waitFor('the Quicknet Arkade operator', () => json(`${ark}/v1/info`))
  }
  if (info.network !== 'regtest' || !info.version?.endsWith('-quicknet')) {
    throw new Error(`Expected the pinned Quicknet regtest operator at ${ark}`)
  }
  return info
}

async function requireFreePort(port) {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', () => reject(new Error(`Preview port ${port} is already in use`)))
    server.listen(port, host, resolve)
  })
  await new Promise(resolve => server.close(resolve))
}

async function fundWallet(admin, info) {
  const wallet = () => json(`${admin}/api/wallet`)
  const current = await wallet()
  if (current.balance.available >= required) return
  if (current.balance.boarding.total < required) {
    if (!/^bcrt1[a-z0-9]+$/.test(current.boardingAddress)) throw new Error('Expected a local regtest boarding address')
    prepareBoarding(info)
    console.log('Funding the preview vault wallet on regtest.')
    await regtest(['faucet', current.boardingAddress, '0.01', '--confirm'])
  }
  let ready = await waitFor('confirmed boarding funds', async () => {
    const state = await wallet()
    return state.balance.available >= required || state.balance.boarding.confirmed >= required ? state : undefined
  })
  const deadline = Date.now() + 60_000
  while (ready.balance.available < required && ready.balance.boarding.confirmed >= required) {
    try {
      await json(`${admin}/api/wallet/settle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, 70_000)
      break
    } catch (error) {
      if (error.cause?.code !== 'BOARDING_INDEX_PENDING' || Date.now() >= deadline) throw error
      await pause(1_000, undefined, { signal: cancellation.signal })
      ready = await wallet()
    }
  }
  await waitFor('settled vault funding', async () => (await wallet()).balance.available >= required, 120_000)
}

async function main() {
  if (values.help) {
    console.log('node scripts/beacon-local.mjs [--api-port 49111] [--admin-port 49112] [--port 49113]')
    console.log('Starts one Elastic treasury and four game vaults on the isolated regtest stack.')
    return
  }
  const ports = [values['api-port'] ?? basePort + 1, values['admin-port'] ?? basePort + 2, values.port ?? basePort + 3].map(Number)
  if (new Set(ports).size !== 3 || ports.some(port => !Number.isInteger(port) || port < 1024 || port > 65535)) {
    throw new Error('Choose three distinct ports from 1024 through 65535')
  }
  const [apiPort, adminPort, appPort] = ports
  const api = local(apiPort), admin = local(adminPort), app = local(appPort)
  const entry = join(root, 'packages/server/dist/index.js'), vite = join(root, 'node_modules/vite/bin/vite.js')
  if (![entry, vite, join(root, 'packages/lib/dist/beacon-vault.js')].every(existsSync)) {
    throw new Error('Run npm ci --include=dev and npm run build:server before starting the preview')
  }
  await Promise.all(ports.map(requireFreePort))
  const info = await verifyRegtest()
  checkProject()
  const serverDone = launch('Coinflip API', [entry], {
    NODE_ENV: 'development',
    ARK_SERVER_URL: ark, ARK_SERVER_PUBLIC_URL: ark,
    ESPLORA_URL: esplora, ESPLORA_PUBLIC_URL: esplora,
    PUBLIC_HOST: host, PUBLIC_PORT: String(apiPort), ADMIN_HOST: host, ADMIN_PORT: String(adminPort),
    DATA_DIR: join(root, `.dev-beacon-${apiPort}-data`),
    CLIENT_DIR: '',
    BEACON_EXECUTOR_URL: stack.executor, BEACON_EXECUTOR_ADMIN_URL: stack.admin,
  })
  const requireRunning = done => done.then(error => { throw new Error(error || 'Preview service stopped') })
  const serverStopped = requireRunning(serverDone)
  const control = await Promise.race([serverStopped, configureVault(api, admin, info)])
  const appDone = launch('Vite', [vite, '--host', host, '--port', String(appPort), '--strictPort', '--force'], {
    NODE_ENV: 'development', COINFLIP_BEACON_PORT: String(appPort), COINFLIP_API_URL: api, VUE_APP_API_URL: '', BASE_URL: '/',
  })
  const appStopped = requireRunning(appDone)
  await Promise.race([serverStopped, appStopped, waitFor('the Vite API proxy', async () =>
    (await json(`${app}/api/beacon`)).descriptor?.controlAssetId === control)])
  console.log(`Elastic table ${app}/`)
  console.log(`Local admin ${admin}/`)
  await Promise.race([serverStopped, appStopped])
}

async function configureVault(api, admin, info) {
  const network = await waitFor('the Coinflip API', () => json(`${api}/api/network`))
  if (network.network !== 'regtest' || network.operatorUrl !== ark) throw new Error('Coinflip API is not using the verified local operator')
  const pool = await waitFor('the local admin API', () => json(`${admin}/api/admin/beacon`))
  if (pool.descriptor && pool.descriptor.beacon?.elasticDirect !== 1) {
    throw new Error('This port’s data directory uses a different vault version. Use another API port.')
  }
  if (!pool.descriptor) {
    if (pool.status === 'unconfigured') await fundWallet(admin, info)
    await json(`${admin}/api/admin/beacon/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(seed),
    }, 120_000)
  }
  return waitFor('the indexed Elastic treasury and four game vaults', async () => {
    const state = await json(`${api}/api/beacon`)
    const bank = state.descriptor
    if (bank?.network !== 'regtest' || bank.operatorUrl !== ark || bank.beacon?.elasticDirect !== 1 ||
        !state.snapshot || state.games?.length !== 4 || !state.games.every(game => game.snapshot &&
          game.descriptor?.bootstrapTxid === bank.bootstrapTxid && game.descriptor.shareAssetId === bank.shareAssetId)) return
    if (!pool.descriptor && state.snapshot.activeCount !== 4) return
    if (new Set([bank.controlAssetId, ...state.games.map(game => game.descriptor.controlAssetId)]).size === 5) return bank.controlAssetId
  }, 150_000)
}

function stop() {
  cancellation.abort()
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}

process.once('SIGINT', stop)
process.once('SIGTERM', stop)
try { await main() }
catch (error) {
  if (!cancellation.signal.aborted) {
    console.error(`Beacon preview could not start or continue. ${error.message}`)
    process.exitCode = 1
  }
} finally { stop() }
