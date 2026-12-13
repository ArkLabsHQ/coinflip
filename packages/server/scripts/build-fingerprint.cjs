const { createHash } = require('node:crypto')
const { readFileSync, readdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

function list(directory, prefix = '') {
  return readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)
    .flatMap(entry => {
      const name = prefix + entry.name
      return entry.isDirectory() ? list(join(directory, entry.name), name + '/')
        : entry.isFile() ? [name] : []
    })
}

function fingerprint(server, lib) {
  const hash = createHash('sha256')
  for (const [prefix, directory] of [['server', server], ['lib', lib]]) {
    const files = list(directory).filter(name => /\.(?:[cm]?js)$/.test(name) ||
      (prefix === 'server' && name === 'admin/dashboard.html') ||
      (prefix === 'lib' && /^artifact\/[a-z_]+\.json$/.test(name)))
    if (!files.includes('index.js')) throw new Error('Missing compiled ' + prefix + ' entry point')
    for (const name of files) {
      const source = readFileSync(join(directory, name), 'utf8').replace(/\r\n/g, '\n')
      hash.update(JSON.stringify([prefix + '/' + name, source]))
    }
  }
  return hash.digest('hex')
}

if (require.main === module) {
  const server = join(__dirname, '../dist')
  const lib = join(__dirname, '../../lib/dist')
  const digest = fingerprint(server, lib)
  if (!process.argv.includes('--print')) writeFileSync(join(server, 'build-fingerprint.json'), JSON.stringify(digest) + '\n')
  console.log(digest)
}

module.exports = { fingerprint }
