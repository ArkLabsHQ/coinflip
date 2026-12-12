import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { parseEnv } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
if (!args.length || args[0] === '--help') {
  console.log('npm run regtest -- <start|stop|clean|faucet|mine|rpc> [--env <file>]')
  process.exit(args.length ? 0 : 1)
}

const envIndex = args.indexOf('--env')
if (envIndex !== -1 && (!args[envIndex + 1] || args[envIndex + 1].startsWith('--'))) {
  throw new Error('--env requires a path')
}
const envFile = resolve(envIndex >= 0 ? args[envIndex + 1] : process.env.REGTEST_ENV || join(root, '.env.regtest.quicknet'))
const config = { ...parseEnv(readFileSync(envFile, 'utf8')), ...process.env }
if (!/^coinflip-[a-z0-9-]+$/.test(config.REGTEST_PROJECT || '') || !/^cf[a-z0-9]+-$/.test(config.REGTEST_CONTAINER_PREFIX || '')) {
  throw new Error('Expected an isolated CoinFlip regtest project and container prefix')
}
if (envIndex === -1) args.push('--env', envFile)
else args[envIndex + 1] = envFile

const source = join(root, '.research', 'regtest-quicknet')
const revision = '9a48e981f5f55ce1c023e7904b359b648f5835ad'
const git = args => execFileSync('git', args, { cwd: source, stdio: 'inherit' })
if (!existsSync(join(source, 'regtest.mjs'))) {
  mkdirSync(source, { recursive: true })
  if (!existsSync(join(source, '.git'))) git(['init'])
  git(['fetch', '--depth=1', 'https://github.com/ArkLabsHQ/arkade-regtest.git', revision])
  git(['checkout', '--detach', 'FETCH_HEAD'])
}
const actual = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim()
if (actual !== revision) throw new Error('Unexpected regtest revision: ' + actual)

if (args[0] === 'start') {
  const compose = join(source, 'docker', 'compose.ark.yml')
  const config = readFileSync(compose, 'utf8')
  const anchor = "      EXECUTOR_MIN_DELEGATION_EXPIRY: '0'"
  if (!config.includes(anchor)) throw new Error('Quicknet regtest Executor configuration has changed')
  if (!config.includes('      EXECUTOR_RESERVE:')) {
    writeFileSync(compose, config.replace(anchor, anchor + "\n      EXECUTOR_RESERVE: '${EXECUTOR_RESERVE:-2h}'"))
  }
  const chain = join(source, 'lib', 'chain.mjs')
  const chainSource = readFileSync(chain, 'utf8')
  const createWallet = "bitcoinCli(['createwallet', WALLET], {capture: true})"
  if (chainSource.includes(createWallet)) {
    const wallet = "bitcoinCli(['loadwallet', WALLET, 'true'], {capture: true})\n        " +
      "if (loadedWalletCount() === 0) bitcoinCli(['-named', 'createwallet', `wallet_name=${WALLET}`, 'load_on_startup=true'], {capture: true})"
    writeFileSync(chain, chainSource.replace(createWallet, wallet))
  }

  const context = join(root, 'scripts')
  const dockerfile = join(context, 'regtest-quicknet.Dockerfile')
  for (const target of ['arkd', 'signer']) {
    const tag = `coinflip-regtest/${target}:v0.9.27-vm0.2.2`
    if (spawnSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }).status === 0) continue
    execFileSync('docker', ['build', '--file', dockerfile, '--target', target, '--tag', tag, context], { stdio: 'inherit' })
  }
}
const result = spawnSync(process.execPath, [join(source, 'regtest.mjs'), ...args], { cwd: root, stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
