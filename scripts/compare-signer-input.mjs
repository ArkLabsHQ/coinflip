import { readFileSync } from 'node:fs'
import { compareSignerRequest } from './signer-input.mjs'

// Offline only. No raw PSBTs, logs or decoder errors go to the console.
try {
  if (process.argv.length !== 3 || process.stdin.isTTY) throw Error()
  const audit = JSON.parse(readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, ''))
  const chunks = []
  let length = 0
  for await (const chunk of process.stdin) {
    length += chunk.length
    if (length > 600000) throw Error()
    chunks.push(chunk)
  }
  const report = compareSignerRequest(audit, JSON.parse(Buffer.concat(chunks).toString('utf8')))
  console.log(JSON.stringify(report, null, 2))
  if (!report.matchesAudit) process.exitCode = 2
} catch {
  console.error('Expected a complete pending audit and one signer request on stdin. See docs/BEACON.md.')
  process.exitCode = 1
}
