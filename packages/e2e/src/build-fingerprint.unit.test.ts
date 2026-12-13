import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const { fingerprint } = require('../../server/scripts/build-fingerprint.cjs') as {
  fingerprint: (server: string, lib: string) => string
}

it('marks changes to the server and local library independently of paths and line endings', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'coinflip-build-'))
  const source = [
    ['server/index.js', 'require("./routes.js")'],
    ['server/routes.js', 'exports.health = true'],
    ['server/admin/dashboard.html', '<p>Pool</p>'],
    ['lib/index.js', 'exports.funded = true'],
    ['lib/artifact/quicknet_check.json', '{"version":1}'],
  ] as const
  const write = (target: string, file: string, content: string) => {
    const path = join(tmp, target, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  const measure = (target: string) => fingerprint(join(tmp, target, 'server'), join(tmp, target, 'lib'))
  try {
    expect(() => measure('.')).toThrow()
    for (const [file, value] of source) write('first', file, value + '\n')
    for (const [file, value] of [...source].reverse()) write('second', file, value + '\r\n')
    const baseline = measure('first')
    expect(baseline).toMatch(/^[a-f0-9]{64}$/)
    for (const name of ['server/build-fingerprint.json', 'server/index.js.map', 'server/coinflip.db', 'lib/index.d.ts', 'lib/.env']) {
      write('second', name, 'excluded')
    }
    expect(measure('second')).toBe(baseline)
    for (const [file, value] of source) {
      write('second', file, value + '\nchanged\n')
      expect(measure('second')).not.toBe(baseline)
      write('second', file, value + '\n')
    }
    expect(measure('second')).toBe(baseline)
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})
