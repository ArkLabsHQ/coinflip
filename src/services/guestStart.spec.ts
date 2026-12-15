// @vitest-environment node
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import policy from './mutinynet.json'

const script = readFileSync(new URL('../guest-start.js', import.meta.url), 'utf8')
function startup(path: string, returningWallet: boolean, host = policy.site) {
  const fetch = vi.fn<(url: string) => Promise<Response>>(async () => new Response())
  runInNewContext(script, {
    document: { currentScript: { dataset: { base: '/', api: '', site: policy.site, defaultPool: policy.defaultPool } } },
    location: new URL('https://' + host + path), window: {}, URL, performance, AbortSignal, fetch, setTimeout: vi.fn(),
    localStorage: { getItem: (key: string) => key === 'wallet_pubkey' && returningWallet ? 'public' : null },
  })
  return fetch.mock.calls.map(call => call[0])
}

it('only starts a wallet configuration lookup for a returning wallet', () => {
  expect(startup('/pool', false)).toEqual(['/api/beacon', '/api/beacon/activity'])
  expect(startup('/pool', true)).toEqual(['/api/beacon', '/api/beacon/activity', '/api/network'])
})

it('uses the active network for archived pools and the selected lane elsewhere', () => {
  expect(startup('/lanes/paired/pool', true)).toEqual(['/lanes/paired/api/beacon', '/api/network'])
  expect(startup('/lanes/elastic/pool', true)).toEqual(['/lanes/elastic/api/beacon', '/lanes/elastic/api/beacon/activity', '/lanes/elastic/api/network'])
  expect(startup('/lanes/north/pool', true)).toEqual(['/lanes/north/api/beacon', '/api/network'])
  expect(startup('/lanes/green/', true, 'localhost')).toEqual(['/lanes/green/api/beacon', '/lanes/green/api/network'])
})
