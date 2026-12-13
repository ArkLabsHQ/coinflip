import { readFileSync } from 'node:fs'
import { compareSignerWarnings } from './signer-warning.mjs'

// Read one bounded, private JSON export over stdin. Never echo log contents
// or decoder messages. This diagnostic has no network or admission controls.
try {
  if (process.argv.length !== 3 || process.stdin.isTTY) throw Error()
  const audit = JSON.parse(readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, ''))
  const chunks = []
  let length = 0
  for await (const chunk of process.stdin) {
    length += chunk.length
    if (length > 8 * 1024 * 1024) throw Error()
    chunks.push(chunk)
  }
  const entries = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''))
  const result = compareSignerWarnings(audit, entries)
  console.log(JSON.stringify(result, null, 2))
  if (result.result !== 'one-candidate') process.exitCode = 2
} catch {
  console.error('Expected a verified pending audit and a bounded enclave log JSON array on stdin. See docs/BEACON.md.')
  process.exitCode = 1
}
