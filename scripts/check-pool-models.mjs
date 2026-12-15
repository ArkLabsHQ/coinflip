import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const directory = fileURLToPath(new URL('../spec/tla/', import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'coinflip-tlc-'))
const version = 'v1.7.4'
const digest = '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88'

async function tools() {
  const local = process.env.LOCALAPPDATA || join(homedir(), '.cache')
  const jar = resolve(process.env.TLA_JAR || join(local, 'tla-model', version, 'tla2tools.jar'))
  let bytes
  if (existsSync(jar) || process.env.TLA_JAR) {
    bytes = readFileSync(jar)
  } else {
    const url = 'https://github.com/tlaplus/tlaplus/releases/download/' + version + '/tla2tools.jar'
    const response = await fetch(url, { signal: AbortSignal.timeout(60000) })
    if (!response.ok) throw new Error('TLC download failed with HTTP ' + response.status)
    bytes = Buffer.from(await response.arrayBuffer())
  }
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('TLC checksum mismatch')
  const pinned = join(scratch, 'tlc.jar')
  writeFileSync(pinned, bytes)
  return pinned
}

function check(jar, name, cfg) {
  const body = readFileSync(join(directory, cfg), 'utf8')
  const expected = body.split(/\r?\n/)[0].match(/^\\\* EXPECT: (GREEN|(?:Invariant|Property) (\w+) is violated)$/)
  const green = cfg === name + '.cfg'
  if (!expected || green !== (expected[1] === 'GREEN')) throw new Error('Invalid expectation in ' + cfg)
  const args = ['-Xmx2500m', '-XX:+UseParallelGC', '-cp', jar, 'tlc2.TLC', '-workers', '2',
    '-metadir', mkdtempSync(join(scratch, 'states-')), '-config', cfg, ...(green ? ['-coverage', '1'] : []), name]
  const run = spawnSync(process.env.JAVA || 'java', args, {
    cwd: directory, encoding: 'utf8', timeout: 240000, maxBuffer: 32 * 1024 * 1024,
  })
  if (run.error) throw run.error
  const out = run.stdout
  const states = out.match(/([\d,]+) distinct states found, 0 states left on queue/)?.[1].replaceAll(',', '')
  const actions = [...out.matchAll(/^<(\w+) line .+>: \d+:(\d+)\s*$/gm)]
  const temporal = expected[1].startsWith('Property ')
  const ok = green ? run.status === 0 && out.includes('Model checking completed. No error has been found.') &&
    Number(states) > 1 && actions.length > 1 && actions.every(match => Number(match[2]) > 0) :
    temporal ? run.status === 13 && out.includes('Temporal properties were violated') &&
      body.split(/\r?\n/).filter(line => /^PROPERT/.test(line)).join() === 'PROPERTY ' + expected[2] :
      run.status === 12 && out.includes('Error: ' + expected[1])
  if (!ok) {
    console.error(out, run.stderr)
    throw new Error(cfg + ' did not match ' + expected[1] + ' or contained an unreachable action')
  }
  console.log(cfg, green ? states + ' distinct states, all actions covered' : 'caught ' + expected[2])
}

try {
  const jar = await tools()
  const files = readdirSync(directory)
  const all = files.filter(f => f.endsWith('.tla')).map(f => f.slice(0, -4))
  const selection = new Set(process.argv.slice(2))
  for (const name of selection) if (!all.includes(name)) throw new Error('Unknown pool model ' + name)
  const models = all.filter(name => !selection.size || selection.has(name))
  const configs = files.filter(f => f.endsWith('.cfg') && !f.endsWith('_Sim.cfg') &&
    (!selection.size || selection.has(f.split(/[_.]/)[0])))
  if (!models.length) throw new Error('No pool models')
  for (const name of models) {
    const faults = configs.filter(f => f.startsWith(name + '_'))
    if (!faults.length) throw new Error('Missing fault checks for ' + name)
    check(jar, name, name + '.cfg')
    for (const config of faults) check(jar, name, config)
  }
  if (configs.some(f => !models.includes(f.split(/[_.]/)[0]))) throw new Error('Orphaned model configuration')
  console.log(models.length, models.length === 1 ? 'model' : 'models', 'passed with',
    configs.length - models.length, 'expected counterexamples')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
