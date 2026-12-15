import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { execFileSync } from 'node:child_process'

const root = fileURLToPath(new URL('../', import.meta.url))
const envFile = resolve(process.env.REGTEST_ENV || resolve(root, '.env.regtest.quicknet'))
const config = { ...parseEnv(readFileSync(envFile, 'utf8')), ...process.env }
const project = config.REGTEST_PROJECT
const prefix = config.REGTEST_CONTAINER_PREFIX
if (!/^coinflip-[a-z0-9-]+$/.test(project || '') || !/^cf[a-z0-9]+-$/.test(prefix || '')) {
  throw new Error('Expected an isolated CoinFlip regtest project and container prefix')
}
function endpoint(name) {
  const port = Number(config[name])
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid regtest port for ' + name)
  return 'http://127.0.0.1:' + port
}

// A fresh output inside the renewal window would be re-registered every round.
const renewalSeconds = Math.max(7200, Number(config.ARKD_UNILATERAL_EXIT_DELAY) + 5100)
if (!(Number(config.ARKD_VTXO_TREE_EXPIRY) > renewalSeconds)) {
  throw new Error('Use a longer-lived regtest stack for interactive play. This one renews fresh outputs immediately.')
}

export const stack = {
  envFile, project, prefix,
  ark: endpoint('ARKD_PORT'),
  esplora: endpoint('MEMPOOL_WEB_PORT') + '/api',
  executor: endpoint('EXECUTOR_HTTP_PORT'),
  admin: endpoint('EXECUTOR_ADMIN_PORT'),
  env: { REGTEST_PROJECT: project, REGTEST_CONTAINER_PREFIX: prefix, REGTEST_ENV: envFile },
}

export function checkProject() {
  for (const service of ['arkd', 'bitcoin']) {
    const actual = execFileSync('docker', ['inspect', '--format', '{{ index .Config.Labels "com.docker.compose.project" }}',
      prefix + service], { encoding: 'utf8' }).trim()
    if (actual !== project) throw new Error('Unexpected Compose project for ' + service)
  }
}

export function regtestCommand(...args) {
  return execFileSync(process.execPath, [resolve(root, 'scripts/regtest.mjs'), ...args, '--env', stack.envFile],
    { env: { ...process.env, ...stack.env }, encoding: 'utf8', timeout: 60_000, windowsHide: true })
}

export function prepareBoarding(info) {
  const tip = JSON.parse(regtestCommand('rpc', 'getblockchaininfo'))
  if (info.network !== 'regtest' || tip.chain !== 'regtest') throw new Error('Expected the local regtest chain')
  // Catch up before funding so the confirmation block cannot age a fresh deposit past its exit delay.
  const delay = Number(info.boardingExitDelay)
  if (delay >= 512 && Date.now() / 1000 - tip.mediantime >= delay - 120) {
    regtestCommand('mine', '6')
    console.log('Advanced the idle regtest median time before boarding')
  }
}
