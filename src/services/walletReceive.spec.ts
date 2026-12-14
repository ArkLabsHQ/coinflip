import { RestArkProvider, SingleKey, type Wallet } from '@arkade-os/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MUTINYNET_OPERATOR } from './mutinynet'
import { receiveLightningAddress } from './walletReceive'

const domain = 'lnurl.mutinynet.arkade.sh'
const origin = 'https://' + domain
const username = 'silvermaple'
const lightningAddress = username + '@' + domain
const receivePath = '/.well-known/lnurlp/' + username
const arkadeAddress = 'tark1qpf3lesxsy69q0f8yvfnyf7gv7kglfkg83fhaxjyc0zmm0wtrl3n024rshrsa8fnnv73w38094qfl9jp5g7pzdc8j2m58metfpd8rcd37nqs45'
const boardingAddress = 'tb1q2j7y87xq0f3n4h406xjslns60vvj9mnzkl0jx4'

function wallet(network = 'mutinynet', operator = MUTINYNET_OPERATOR): Wallet {
  return {
    network: { name: network },
    arkProvider: new RestArkProvider(operator),
    identity: SingleKey.fromHex('1'.padStart(64, '0')),
    getAddress: async () => arkadeAddress,
    getBoardingAddress: async () => boardingAddress,
  } as unknown as Wallet
}

function server(options: { lookupFails?: boolean; bindingFailsOnce?: boolean; available?: boolean; callback?: string } = {}) {
  let token: string | undefined
  let binding = {}
  let attempts = 0
  const entry = { domain, username, handle: username, createdAt: 123, lightningAddress, status: 'active', sessionLnurl: null }
  const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input)
    const method = init?.method ?? 'GET'
    const authorization = new Headers(init?.headers).get('authorization')
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    expect(url.origin).toBe(origin)
    if (method === 'GET' && url.pathname === '/lnurl/address') {
      if (options.lookupFails) return new Response(null, { status: 503 })
      if (token) expect(authorization).toBe('Bearer ' + token)
      return Response.json(token ? [{ ...entry, ...binding }] : [])
    }
    if (method === 'GET' && url.pathname === '/lnurl/domain') {
      return Response.json({ domain, allocationModes: ['random'], requireApiKey: false })
    }
    if (method === 'POST' && url.pathname === '/lnurl/address') {
      expect(token).toBeUndefined()
      expect(body).toEqual({ token: expect.stringMatching(/^[a-f0-9]{64}$/), domain })
      token = body.token
      return Response.json(entry)
    }
    if (method === 'POST' && url.pathname === '/lnurl/address/' + username + '/arkade') {
      expect(authorization).toBe('Bearer ' + token)
      expect(body).toMatchObject({
        domain, arkadeAddress, boardingAddress, claimPublicKey: expect.stringMatching(/^0[23][a-f0-9]{64}$/),
      })
      if (++attempts === 1 && options.bindingFailsOnce) return new Response(null, { status: 503 })
      binding = body
      return Response.json({ status: 'OK' })
    }
    if (method === 'GET' && url.pathname === receivePath) {
      expect(authorization).toBeNull()
      return Response.json({
        tag: 'payRequest', minSendable: 1000, maxSendable: 100_000_000,
        callback: options.callback ?? origin + receivePath + '/callback',
        metadata: JSON.stringify([['text/plain', 'Receive in CoinFlip'], ['text/identifier', lightningAddress]]),
        paymentOptions: [{ id: 'lightning', type: 'lightning', available: options.available ?? true }],
      })
    }
    throw new Error('Unexpected LNURL request ' + method + ' ' + url.pathname)
  })
  vi.stubGlobal('fetch', fetcher)
  const requests = () => fetcher.mock.calls.map(([url, init]) => (init?.method ?? 'GET') + ' ' + new URL(url).pathname)
  return { fetcher, requests }
}

afterEach(() => vi.unstubAllGlobals())

describe('wallet Lightning receive', () => {
  it('claims a random name and restores it with the same wallet key', async () => {
    const { requests } = server()
    const first = await receiveLightningAddress(wallet(), new AbortController().signal)
    expect(first).toEqual({ address: lightningAddress, lnurl: expect.stringMatching(/^lnurl1/i) })
    expect(requests()).toContain('POST /lnurl/address')
    expect(requests()).toContain('POST /lnurl/address/' + username + '/arkade')
    const count = requests().length

    expect(await receiveLightningAddress(wallet(), new AbortController().signal)).toEqual(first)
    expect(requests().slice(count)).toContain('GET /lnurl/address')
    expect(requests().filter(request => request.startsWith('POST'))).toHaveLength(2)
  })

  it('recovers the existing name when creation succeeded but binding failed', async () => {
    const { requests } = server({ bindingFailsOnce: true })
    await expect(receiveLightningAddress(wallet(), new AbortController().signal)).rejects.toThrow()
    expect(await receiveLightningAddress(wallet(), new AbortController().signal))
      .toMatchObject({ address: lightningAddress })
    expect(requests().filter(request => request === 'POST /lnurl/address')).toHaveLength(1)
    expect(requests().filter(request => request === 'POST /lnurl/address/' + username + '/arkade')).toHaveLength(2)
  })

  it('does not claim a new name when address lookup fails', async () => {
    const { requests } = server({ lookupFails: true })
    await expect(receiveLightningAddress(wallet(), new AbortController().signal)).rejects.toThrow()
    expect(requests()).toContain('GET /lnurl/address')
    expect(requests().some(request => request.startsWith('POST'))).toBe(false)
  })

  it('does not claim an address while switching away from a wallet', async () => {
    const { fetcher, requests } = server()
    const started = Promise.withResolvers<void>()
    const lookup = Promise.withResolvers<Response>()
    fetcher.mockImplementationOnce(async () => {
      started.resolve()
      return lookup.promise
    })
    const controller = new AbortController()
    const receive = receiveLightningAddress(wallet(), controller.signal)
    await started.promise
    controller.abort()
    lookup.resolve(Response.json([]))
    await expect(receive).rejects.toThrow()
    expect(requests()).toEqual(['GET /lnurl/address'])
  })

  it.each([
    ['regtest', MUTINYNET_OPERATOR],
    ['mutinynet', 'https://other.example'],
  ])('does not provision for network %s using %s', async (network, operator) => {
    const { fetcher } = server()
    await expect(receiveLightningAddress(wallet(network, operator), new AbortController().signal)).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('rejects a registered address whose Lightning rail is unavailable', async () => {
    const { requests } = server({ available: false })
    await expect(receiveLightningAddress(wallet(), new AbortController().signal)).rejects.toThrow()
    expect(requests()).toContain('GET ' + receivePath)
  })

  it('rejects a pay request whose callback is on a different origin', async () => {
    const { requests } = server({ callback: 'https://other.example/callback' })
    await expect(receiveLightningAddress(wallet(), new AbortController().signal)).rejects.toThrow()
    expect(requests()).toContain('GET ' + receivePath)
  })
})
