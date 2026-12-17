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
  beacon_elastic_partial_bank: 'sha256:130e0541d86cc382792eb30879a54ed4ee317e3c202fda6da3d66b156ec7b36e',
  beacon_elastic_partial_liquidity: 'sha256:55505485c1f5ecb38a16c9d49fae1632b82f67023cd9e39f967cbd285560cd8f',
  beacon_elastic_partial_game: 'sha256:3a8c2569a3cd96845f691e9a5a14ee61e2f4b50d27ab7c5379ec0e6c8ed284ea',
  beacon_elastic_bank: 'sha256:545ca6f4fc92f0fcae3eab18451849a1c10adab6a8342a46007a3a0c4a869336',
  beacon_elastic_game: 'sha256:ae794f2b29bada624ce626a61923877fbcea8908d94d487d8c2ce7ab66284887',
  beacon_elastic_liquidity: 'sha256:cc47b843306c48e398a97264ea4e3d55e49ff539f7d5a7b1b3b2238fcc4ebef6',
  evmnet_check: 'sha256:e1d08757db751af597e53d23fdd3b0a92af116cee405bd79fac8ea95f2764e29',
  beacon_arcade_evmnet: 'sha256:ba1afe1aa980112c630b7fc3607f152ff23848dc986f737baacaf5f60d892a56',
  beacon_liquidity: 'sha256:269043a9699259bb70b11e34ad547f47408b58b67f554ed18e77e6e49bd92849',
  beacon_wager: 'sha256:b6139ca88a9b5ad2435a8e70be1e784645707e55f58f68c52b6a0752c6bf3146',
  beacon_arcade_atomic: 'sha256:ea2b45030088267d903f03f71dc6879a5ccaed0cff4857c41adb3daa383d4070',
  quicknet_check: 'sha256:acbaadf4d98a5623842830ec4014e5f04296aea81ec228c1fe7275b832e6b4ce',
  beacon_arcade_checked: 'sha256:00fa17975cdb33da2ac42b10289cb84213bba845db44c5080fd8227ef5d1dfc6',
  beacon_member: 'sha256:ce7aece579755bbe59f4bcd491b70f89fc5ab2d3344cb00b1c444f819cd9a289',
  beacon_order: 'sha256:583aaa19d6834632d79ce1d4ccddd5cd0abc18cf7027daf60aa7d731903d28a5',
  beacon_arcade: 'sha256:c46fc948dbaff8116e1e64b12cc86d28c859db3baa94b3d13d4ef14aed1f194c',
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
