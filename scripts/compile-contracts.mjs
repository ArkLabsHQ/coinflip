import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const compilerCommit = '5ff97f8f04a77163e21426db59259a80e3ae400a'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const beaconCompilerCommit = 'e8a463b13e907c86359873f19dd9a1ebb0b1df5e'
// Changes to a funded program require a new version and a recovery path.
const fundedPrograms = {
  beacon_member: 'sha256:ce7aece579755bbe59f4bcd491b70f89fc5ab2d3344cb00b1c444f819cd9a289',
  beacon_order: 'sha256:583aaa19d6834632d79ce1d4ccddd5cd0abc18cf7027daf60aa7d731903d28a5',
  beacon_vault: 'sha256:b1daeb1b27e022f3bf22d9f33ee437d0350766bb4d03fb0fcfb6e6203577f2a4',
  beacon_arcade: 'sha256:c46fc948dbaff8116e1e64b12cc86d28c859db3baa94b3d13d4ef14aed1f194c',
}

const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, stdio: 'inherit' })
function compile(revision, source, names) {
  const compiler = source ?? join(tmpdir(), `coinflip-compiler-${revision}`)
  if (!existsSync(join(compiler, 'Cargo.toml'))) {
    if (source) throw new Error('Compiler source must name an existing compiler checkout')
    mkdirSync(compiler, { recursive: true })
    run('git', ['init'], compiler)
    run('git', ['remote', 'add', 'origin', 'https://github.com/arkade-os/compiler.git'], compiler)
    run('git', ['fetch', '--depth=1', 'origin', revision], compiler)
    run('git', ['checkout', '--detach', 'FETCH_HEAD'], compiler)
  }
  const actual = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: compiler, encoding: 'utf8' }).trim()
  if (actual !== revision) throw new Error(`Expected compiler ${revision}, found ${actual}`)
  const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: compiler, encoding: 'utf8' }).trim()
  if (dirty) throw new Error('Compiler checkout has local changes')
  const check = process.argv.includes('--check')
  const temporary = mkdtempSync(join(tmpdir(), 'coinflip-artifacts-'))
  try {
    for (const name of names) {
      const output = join(temporary, `${name}.json`)
      const base = name === 'beacon_member' || name === 'beacon_order' ? 'node_modules/@arkade-os/spellbook/contracts' : 'contracts'
      const includes = revision === beaconCompilerCommit ? ['--include-path', 'node_modules'] : []
      run('cargo', ['run', '--locked', '--quiet', '--manifest-path', join(compiler, 'Cargo.toml'), '--', ...includes, `${base}/${name}.ark`, '-o', output, '--deny', 'warnings'])
      const artifact = JSON.parse(readFileSync(output, 'utf8'))
      if (fundedPrograms[name] && artifact.codeHash !== fundedPrograms[name]) {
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

if (!process.argv.includes('--beacon-only')) {
  compile(compilerCommit, process.env.ARKADEC_SOURCE, ['coinflip', 'contest', 'bankroll_vault', 'fresh_pool_input', 'pool_game_vault'])
}
compile(beaconCompilerCommit, process.env.BEACON_ARKADEC_SOURCE, ['beacon_member', 'beacon_order', 'beacon_vault', 'beacon_arcade'])
