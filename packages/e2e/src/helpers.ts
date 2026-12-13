import { execFileSync, spawn } from 'node:child_process'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { Wallet, RestArkProvider, RestIndexerProvider, EsploraProvider,
  InMemoryWalletRepository, InMemoryContractRepository, type Identity } from '@arkade-os/sdk'

const root = path.resolve(__dirname, '../../..')
const envFile = path.resolve(process.env.REGTEST_ENV || path.join(root, '.env.regtest.quicknet'))
const config = { ...parseEnv(readFileSync(envFile, 'utf8')), ...process.env }
const endpoint = (port: string) => 'http://127.0.0.1:' + config[port]
export const regtest = {
  ark: config.ARK_SERVER_URL || endpoint('ARKD_PORT'),
  esplora: config.ESPLORA_URL || endpoint('MEMPOOL_WEB_PORT') + '/api',
  executor: config.EXECUTOR_URL || endpoint('EXECUTOR_HTTP_PORT'),
  executorAdmin: config.EXECUTOR_ADMIN_URL || endpoint('EXECUTOR_ADMIN_PORT'),
  prefix: config.REGTEST_CONTAINER_PREFIX,
  project: config.REGTEST_PROJECT,
}

// The delayed-acknowledgement fixtures must reconnect before BatchStarted.
// Observe an actual new registration window on the local debug regtest stack.
// No event is synthesized or replayed. Other log formats can run unassisted.
export async function nextRegistrationWindow(): Promise<void> {
  const name = regtest.prefix + 'arkd'
  if (!/^[\w.-]+$/.test(name) || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(regtest.ark).hostname)) {
    throw new Error('Registration timing requires a local regtest stack')
  }
  await new Promise<void>((resolve, reject) => {
    const logs = spawn('docker', ['logs', '--follow', '--tail', '0', name], { windowsHide: true })
    const timer = setTimeout(finish, 5000)
    function finish() { clearTimeout(timer); logs.kill(); resolve() }
    logs.once('error', error => { clearTimeout(timer); reject(error) })
    logs.once('exit', () => { clearTimeout(timer); resolve() })
    for (const stream of [logs.stdout, logs.stderr]) {
      stream.on('data', data => { if (data.toString().includes('started registration stage for new round')) finish() })
    }
  })
}

export function createTestWallet(
  identity: Identity,
  options: Omit<Parameters<typeof Wallet.create>[0], 'identity' | 'operatorProvider' | 'indexerProvider' | 'onchainProvider'> = {},
): Promise<Wallet> {
  for (const url of [regtest.ark, regtest.esplora]) {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
      throw new Error('Tests require local regtest providers')
    }
  }
  return Wallet.create({
    identity,
    operatorProvider: new RestArkProvider(regtest.ark),
    indexerProvider: new RestIndexerProvider(regtest.ark),
    onchainProvider: new EsploraProvider(regtest.esplora),
    settlementConfig: false,
    storage: {
      walletRepository: new InMemoryWalletRepository(),
      contractRepository: new InMemoryContractRepository(),
    },
    ...options,
  })
}

export async function fundWallet(wallet: Wallet, sats: number): Promise<void> {
  if ((await wallet.getArkadeInfo({ requireLive: true })).network !== 'regtest') throw new Error('Cannot fund a non-regtest wallet')
  const address = await wallet.getBoardingAddress()
  if (!address.startsWith('bcrt1')) throw new Error('Cannot fund a non-regtest address')
  const script = path.join(root, 'scripts/regtest.mjs')
  execFileSync(process.execPath, [script, 'faucet', address, String(sats / 1e8), '--confirm', '--env', envFile],
    { stdio: ['ignore', 'pipe', 'pipe'] })
  await waitForBalance(wallet, 'boarding', sats)
  // The wallet index and operator can see a mined boarding transaction at different times.
  const deadline = Date.now() + 30_000
  for (;;) {
    try { await wallet.settle(); break }
    catch (error) {
      if (!(error instanceof Error) || Date.now() >= deadline) throw error
      const notIndexed = /failed to validate boarding input: tx [a-f0-9]{64} not confirmed\b/i.test(error.message)
      if (!notIndexed && !error.message.includes('No inputs found')) throw error
      await sleep(1_000)
    }
  }
  await waitForBalance(wallet, 'settled', sats * 0.9)
}

async function waitForBalance(wallet: Wallet, type: 'boarding' | 'settled', sats: number): Promise<void> {
  const end = Date.now() + 30_000
  do {
    const balance = await wallet.getBalance()
    if ((type === 'boarding' ? balance.boarding.confirmed : balance.settled) >= sats) return
    await sleep(500)
  } while (Date.now() < end)
  throw new Error('Timed out waiting for wallet ' + type + ' balance')
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
