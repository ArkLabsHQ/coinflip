import { stack, checkProject } from './beacon-regtest.mjs'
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
  name: 'Beacon Arcade Regtest',
  initialNavSats: '600000',
  beacon: { depositFeeBps: 50, withdrawalFeeBps: 75, games: 2 },
}
const required = Number(seed.initialNavSats) + 660

async function response(url, options = {}, timeout = 8_000) {
  const result = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(timeout)]),
  })
  if (!result.ok) throw new Error(`${new URL(url).pathname} returned HTTP ${result.status}`)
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
}

async function requireFreePort(port) {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', () => reject(new Error(`Preview port ${port} is already in use`)))
    server.listen(port, host, resolve)
  })
  await new Promise(resolve => server.close(resolve))
}

async function fundWallet(admin) {
  const wallet = () => json(`${admin}/api/wallet`)
  const current = await wallet()
  if (current.balance.available >= required) return
  if (current.balance.boarding.total < required) {
    if (!/^bcrt1[a-z0-9]+$/.test(current.boardingAddress)) throw new Error('Expected a local regtest boarding address')
    console.log('Funding the preview vault wallet on regtest.')
    await regtest(['faucet', current.boardingAddress, '0.01', '--confirm'])
  }
  const ready = await waitFor('confirmed boarding funds', async () => {
    const state = await wallet()
    return state.balance.available >= required || state.balance.boarding.confirmed >= required ? state : undefined
  })
  if (ready.balance.available < required) {
    await json(`${admin}/api/wallet/settle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, 70_000)
    await waitFor('settled vault funding', async () => (await wallet()).balance.available >= required, 120_000)
  }
}

async function main() {
  if (values.help) {
    console.log('node scripts/beacon-local.mjs [--api-port 49111] [--admin-port 49112] [--port 49113]')
    console.log('Set BEACON_LANES=north,south to fund extra independent regtest vaults.')
    return
  }
  const lanes = [...new Set((process.env.BEACON_LANES ?? '').split(',').map(id => id.trim()).filter(Boolean))]
  if (lanes.some(id => id === 'primary' || !/^[a-z][a-z0-9-]{0,23}$/.test(id))) {
    throw new Error('BEACON_LANES must contain valid extra lane IDs, such as north,south')
  }
  const previewLanes = [
    { path: '', name: seed.name },
    ...lanes.map(id => ({ path: `/lanes/${id}`, name: `${seed.name} · ${id}` })),
  ]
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
  await verifyRegtest()
  checkProject()
  const serverDone = launch('Coinflip API', [entry], {
    NODE_ENV: 'development',
    ARK_SERVER_URL: ark, ARK_SERVER_PUBLIC_URL: ark,
    ESPLORA_URL: esplora, ESPLORA_PUBLIC_URL: esplora,
    PUBLIC_HOST: host, PUBLIC_PORT: String(apiPort), ADMIN_HOST: host, ADMIN_PORT: String(adminPort),
    DATA_DIR: join(root, `.dev-beacon-${apiPort}-data`),
    CLIENT_DIR: '',
    BEACON_LANES: lanes.join(','),
    BEACON_EXECUTOR_URL: stack.executor, BEACON_EXECUTOR_ADMIN_URL: stack.admin,
  })
  const requireRunning = done => done.then(error => { throw new Error(error || 'Preview service stopped') })
  const serverStopped = requireRunning(serverDone)
  const vaultByLane = new Map()
  for (const lane of previewLanes) {
    const vault = await Promise.race([serverStopped, configureVault(api + lane.path, admin + lane.path, lane.name)])
    if ([...vaultByLane.values()].includes(vault)) throw new Error(`The vault for ${lane.name} is already in use by another lane`)
    vaultByLane.set(lane.path, vault)
  }
  const appDone = launch('Vite', [vite, '--host', host, '--port', String(appPort), '--strictPort', '--force'], {
    NODE_ENV: 'development', COINFLIP_BEACON_PORT: String(appPort), COINFLIP_API_URL: api, VUE_APP_API_URL: '', BASE_URL: '/',
  })
  const appStopped = requireRunning(appDone)
  await Promise.race([serverStopped, appStopped, Promise.all([...vaultByLane].map(([lanePath, controlAssetId]) =>
    waitFor(`the Vite API proxy at ${lanePath || '/'}`, async () =>
      (await json(`${app}${lanePath}/api/beacon`)).descriptor?.controlAssetId === controlAssetId)))])
  for (const lanePath of vaultByLane.keys()) {
    console.log(`Beacon table ${app}${lanePath}/`)
    console.log(`Local admin ${admin}${lanePath}/`)
  }
  await Promise.race([serverStopped, appStopped])
}

async function configureVault(api, admin, name) {
  const network = await waitFor('the Coinflip API', () => json(`${api}/api/network`))
  if (network.network !== 'regtest' || network.operatorUrl !== ark) throw new Error('Coinflip API is not using the verified local operator')
  const pool = await waitFor('the local admin API', () => json(`${admin}/api/admin/beacon`))
  if (pool.descriptor && pool.descriptor.beacon?.games !== 2) {
    throw new Error('This port’s data directory uses a different vault version. Use another API port.')
  }
  if (!pool.descriptor) {
    if (pool.status === 'unconfigured') await fundWallet(admin)
    await json(`${admin}/api/admin/beacon/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...seed, name, ...(api.endsWith('/lanes/direct') && {
        beacon: { ...seed.beacon, admissionProof: 1, atomicLiquidity: 1, drand: 'evmnet', directAdmission: 1 },
      }) }),
    }, 120_000)
  }
  return waitFor('the indexed beacon vault', async () => {
    const state = await json(`${api}/api/beacon`)
    if (state.descriptor?.network === 'regtest' && state.descriptor.operatorUrl === ark
      && state.descriptor.beacon?.games === 2 && state.snapshot) return state.descriptor.controlAssetId
  })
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
