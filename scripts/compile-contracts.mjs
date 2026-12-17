import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const compilerCommit = 'e8a463b13e907c86359873f19dd9a1ebb0b1df5e'
const spellbook = 'node_modules/@arkade-os/spellbook'
const spellbookSources = {
  beacon_elastic_partial_bank: `${spellbook}/lib`,
  beacon_elastic_partial_liquidity: `${spellbook}/lib`,
  beacon_elastic_bank: `${spellbook}/lib`,
  beacon_elastic_liquidity: `${spellbook}/lib`,
  beacon_member: `${spellbook}/contracts`,
  beacon_order: `${spellbook}/contracts`,
}
// Changes to a funded program require a new version and a recovery path.
const fundedPrograms = {
  beacon_elastic_partial_bank: 'sha256:56194e50232fe60d4ed17ee9f0664729acb129dbf450b5263992e891cf154354',
  beacon_elastic_partial_liquidity: 'sha256:61ae1e0ca77a67c9ff2cf9b406b3575766ff4698206df931579e21b98d7da1a6',
  beacon_elastic_partial_game: 'sha256:3a8c2569a3cd96845f691e9a5a14ee61e2f4b50d27ab7c5379ec0e6c8ed284ea',
  beacon_elastic_bank: 'sha256:e59a95c67fe3c693c9605ba560fb712d16d8d2a0df8b0d1191d5c068bdabc80d',
  beacon_elastic_game: 'sha256:ae794f2b29bada624ce626a61923877fbcea8908d94d487d8c2ce7ab66284887',
  beacon_elastic_liquidity: 'sha256:798d9cfd4deb19e007ddc3b5e76b97d61369b8df6ddf53cb888a15bbd2ab2e93',
  evmnet_check: 'sha256:e1d08757db751af597e53d23fdd3b0a92af116cee405bd79fac8ea95f2764e29',
  beacon_arcade_evmnet: 'sha256:00cbbafa7b5d0f801e8b67c18624766eba05a0aa035f177f7766cd21580ad396',
  beacon_liquidity: 'sha256:269043a9699259bb70b11e34ad547f47408b58b67f554ed18e77e6e49bd92849',
  beacon_wager: 'sha256:b6139ca88a9b5ad2435a8e70be1e784645707e55f58f68c52b6a0752c6bf3146',
  beacon_arcade_atomic: 'sha256:2eca3d527b4b7ca422ab248c313bfcc7e8f1c86c06bb5af00f0a2744ce0aa6e3',
  quicknet_check: 'sha256:acbaadf4d98a5623842830ec4014e5f04296aea81ec228c1fe7275b832e6b4ce',
  beacon_arcade_checked: 'sha256:fb6cc4216595c88fb5cdc1b4eca899d1021739eba41374d1b8310aabe0f58331',
  beacon_member: 'sha256:21151c7e7628e6f077574ab2d22b7aae2435fd1d8e9d7ca9bf661d85d4daaa1d',
  beacon_order: 'sha256:07ff0e08d3bc65a23153bd55791832bb406402d85a03facb0d079c9cb90f8598',
  beacon_arcade: 'sha256:fce91cede1a1d7fecb78bd701de31bf03a3658d64f60ba39dc46d4df6b994c11',
}

const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, stdio: 'inherit' })
function compile(source) {
  const compiler = source ?? join(tmpdir(), `coinflip-compiler-${compilerCommit}`)
  if (!existsSync(join(compiler, 'Cargo.toml'))) {
    if (source) throw new Error('Compiler source must name an existing compiler checkout')
    mkdirSync(compiler, { recursive: true })
    run('git', ['init'], compiler)
    run('git', ['remote', 'add', 'origin', 'https://github.com/arkade-os/compiler.git'], compiler)
    run('git', ['fetch', '--depth=1', 'origin', compilerCommit], compiler)
    run('git', ['checkout', '--detach', 'FETCH_HEAD'], compiler)
  }
  const actual = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: compiler, encoding: 'utf8' }).trim()
  if (actual !== compilerCommit) throw new Error(`Expected compiler ${compilerCommit}, found ${actual}`)
  const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: compiler, encoding: 'utf8' }).trim()
  if (dirty) throw new Error('Compiler checkout has local changes')
  const check = process.argv.includes('--check')
  const temporary = mkdtempSync(join(tmpdir(), 'coinflip-artifacts-'))
  try {
    for (const [name, codeHash] of Object.entries(fundedPrograms)) {
      const output = join(temporary, `${name}.json`)
      const base = spellbookSources[name] ?? 'contracts'
      run('cargo', ['run', '--locked', '--quiet', '--manifest-path', join(compiler, 'Cargo.toml'), '--', '--include-path', 'node_modules', `${base}/${name}.ark`, '-o', output, '--deny', 'warnings'])
      const artifact = JSON.parse(readFileSync(output, 'utf8'))
      if (artifact.codeHash !== codeHash) {
        throw new Error(`${name} changed its code hash. Preserve the funded version and version the new contract.`)
      }
      delete artifact.updatedAt
      for (const path of Object.keys(artifact.source.files)) artifact.source.files[path] = artifact.source.files[path].replaceAll('\r\n', '\n')
      const generated = `${JSON.stringify(artifact, null, 2)}\n`
      const target = join(root, 'packages/lib/src/artifact', `${name}.json`)
      if (check) {
        if (readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== generated) throw new Error(`${name} artifact differs; run npm run contracts:build`)
      } else {
        writeFileSync(target, generated)
      }
    }
  } finally {
    if (dirname(resolve(temporary)) !== resolve(tmpdir()) || !basename(temporary).startsWith('coinflip-artifacts-')) {
      throw new Error('Unexpected artifact build directory')
    }
    rmSync(temporary, { recursive: true, force: true })
  }
}

compile(process.env.BEACON_ARKADEC_SOURCE)
