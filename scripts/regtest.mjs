import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const quicknet = process.argv.includes('--quicknet') || process.env.COINFLIP_REGTEST_QUICKNET === '1'
const args = process.argv.slice(2).filter(arg => arg !== '--quicknet')
if (!args.length) throw new Error('Pass a regtest command, such as start or stop')

const source = join(root, '.research', quicknet ? 'regtest-quicknet' : 'regtest')
const revision = quicknet ? '9a48e981f5f55ce1c023e7904b359b648f5835ad' : 'a1b4fdc859b41281d00d16596408055f254225bf'
const git = args => execFileSync('git', args, { cwd: source, stdio: 'inherit' })
if (!existsSync(join(source, 'regtest.mjs'))) {
  mkdirSync(source, { recursive: true })
  if (!existsSync(join(source, '.git'))) git(['init'])
  git(['fetch', '--depth=1', 'https://github.com/ArkLabsHQ/arkade-regtest.git', revision])
  git(['checkout', '--detach', 'FETCH_HEAD'])
}
const actual = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim()
if (actual !== revision) throw new Error('Unexpected regtest revision: ' + actual)

if (quicknet && args[0] === 'start') {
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
if (!args.includes('--env')) args.push('--env', process.env.REGTEST_ENV || join(root, quicknet ? '.env.regtest.quicknet' : '.env.regtest'))
const result = spawnSync(process.execPath, [join(source, 'regtest.mjs'), ...args], { cwd: root, stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
