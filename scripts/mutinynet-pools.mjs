import { readFileSync } from 'node:fs'

export const mutinynet = JSON.parse(readFileSync(new URL('../src/services/mutinynet.json', import.meta.url), 'utf8'))
export const mutinynetApp = 'https://' + mutinynet.site

export function mutinynetBeaconPath(pool) {
  return (pool === mutinynet.defaultPool ? '' : '/lanes/' + pool) + '/api/beacon'
}
