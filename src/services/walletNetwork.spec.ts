import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MUTINYNET_OPERATOR, MUTINYNET_SITE } from '@/services/mutinynet'
import { getWalletNetwork, rememberWalletNetwork } from './walletNetwork'

const connection = {
  network: 'regtest', operatorUrl: 'http://operator.test:37770', esploraUrl: 'http://operator.test:38000/api',
}
const fetcher = vi.fn()
beforeEach(() => { vi.resetAllMocks(); localStorage.clear(); vi.stubGlobal('fetch', fetcher) })
afterEach(() => { delete window.coinflipInitial; vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('wallet network configuration', () => {
  it('uses the early configuration once, then checks the server on reconnect', async () => {
    window.coinflipInitial = new Map([['/api/network', {
      expires: performance.now() + 3000, result: Promise.resolve(Response.json(connection)),
    }]])
    expect(await getWalletNetwork('wallet-a', connection.operatorUrl)).toEqual(connection)
    expect(fetcher).not.toHaveBeenCalled()
    fetcher.mockResolvedValueOnce(Response.json(connection))
    expect(await getWalletNetwork('wallet-a', connection.operatorUrl)).toEqual(connection)
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it.each([429, 503])('honors the longer retry delay when both endpoints fail (%i)', async status => {
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now)
    expect(rememberWalletNetwork('wallet-a', connection)).toBe(true)
    window.coinflipInitial = new Map([['/api/network', {
      expires: performance.now() + 3000,
      result: Promise.resolve(new Response(null, { status, headers: { 'Retry-After': '12' } })),
    }]])
    fetcher.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '3' } }))
    await expect(getWalletNetwork('wallet-a', connection.operatorUrl)).rejects.toMatchObject({ retryAt: now + 12_000 })
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(connection.operatorUrl + '/v1/info', expect.anything())
  })

  it('uses the published operator, even if a different one was used previously', async () => {
    fetcher.mockResolvedValueOnce(Response.json(connection))
    expect(await getWalletNetwork('wallet-a', 'http://old.test')).toEqual(connection)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/network', expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it('connects a new wallet on a healthy lane when Main is offline', async () => {
    const previousUrl = location.href
    history.replaceState(null, '', '/lanes/green/pool')
    vi.resetModules()
    try {
      fetcher.mockImplementation(async (url: string) => url === '/lanes/green/api/network'
        ? Response.json(connection) : new Response(null, { status: 503 }))
      const { getWalletNetwork: getLaneNetwork } = await import('./walletNetwork')
      expect(await getLaneNetwork('new-wallet', 'http://old.test')).toEqual(connection)
      expect(fetcher).toHaveBeenCalledExactlyOnceWith('/lanes/green/api/network',
        expect.objectContaining({ signal: expect.any(AbortSignal) }))
    } finally {
      history.replaceState(null, '', previousUrl)
      vi.resetModules()
    }
  })

  it('uses only the same wallet/operator cache after checking the live network', async () => {
    expect(rememberWalletNetwork('wallet-a', connection)).toBe(true)
    fetcher.mockRejectedValueOnce(new Error('Arcade offline'))
    fetcher.mockResolvedValueOnce(Response.json({ network: 'regtest' }))
    expect(await getWalletNetwork('wallet-a', connection.operatorUrl)).toEqual(connection)
    expect(fetcher).toHaveBeenLastCalledWith(connection.operatorUrl + '/v1/info', expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it('does not use another wallet’s saved operator during an outage', async () => {
    expect(rememberWalletNetwork('wallet-a', connection)).toBe(true)
    fetcher.mockRejectedValueOnce(new Error('Arcade offline'))
    await expect(getWalletNetwork('wallet-b', connection.operatorUrl)).rejects.toThrow('Arcade offline')
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('reads the same profile key if older cached networking fields are present', async () => {
    const key = 'coinflip.verified-network.v1:' + encodeURIComponent(JSON.stringify(['wallet-a', connection.operatorUrl]))
    localStorage.setItem(key, JSON.stringify({ ...connection, protocolVersion: 'v4', emulator: { url: 'http://emulator.test' } }))
    fetcher.mockRejectedValueOnce(new Error('Arcade offline'))
    fetcher.mockResolvedValueOnce(Response.json({ network: 'regtest' }))
    expect(await getWalletNetwork('wallet-a', connection.operatorUrl)).toEqual(connection)
  })

  it('rejects a changed live network', async () => {
    expect(rememberWalletNetwork('wallet-a', connection)).toBe(true)
    fetcher.mockRejectedValueOnce(new Error('Arcade offline'))
    fetcher.mockResolvedValueOnce(Response.json({ network: 'bitcoin' }))
    await expect(getWalletNetwork('wallet-a', connection.operatorUrl)).rejects.toThrow('different network')
  })

  it('does not turn a failed optional cache write into a failed wallet connection', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage disabled') })
    expect(rememberWalletNetwork('wallet-a', connection)).toBe(false)
  })
})

describe('deployed MutinyNet wallet network', () => {
  const pinned = { network: 'mutinynet', operatorUrl: MUTINYNET_OPERATOR, esploraUrl: null }
  const unrelated = { ...pinned, operatorUrl: 'https://other.example' }
  const cacheKey = (operator: string) => 'coinflip.verified-network.v1:' + encodeURIComponent(JSON.stringify(['wallet-a', operator]))
  beforeEach(() => vi.stubGlobal('location', { hostname: MUTINYNET_SITE }))

  it('uses the pinned operator for a new wallet', async () => {
    fetcher.mockResolvedValueOnce(Response.json({ ...pinned, operatorUrl: pinned.operatorUrl + '/' }))
    expect(await getWalletNetwork('wallet-a', unrelated.operatorUrl)).toEqual(pinned)
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it.each([unrelated, { ...pinned, network: 'regtest' }, { ...pinned, operatorUrl: pinned.operatorUrl + '/alternate' }])(
    'rejects a response outside the deployment pin', async configuration => {
      fetcher.mockResolvedValueOnce(Response.json(configuration))
      await expect(getWalletNetwork('wallet-a', unrelated.operatorUrl)).rejects.toThrow('does not match the MutinyNet deployment')
      expect(fetcher).toHaveBeenCalledOnce()
    },
  )

  it('recovers the verified connection when the latest response and last operator differ from the pin', async () => {
    expect(rememberWalletNetwork('wallet-a', pinned)).toBe(true)
    fetcher.mockResolvedValueOnce(Response.json(unrelated)).mockResolvedValueOnce(Response.json({ network: 'mutinynet' }))
    await expect(getWalletNetwork('wallet-a', unrelated.operatorUrl)).resolves.toEqual(pinned)
    expect(fetcher).toHaveBeenNthCalledWith(2, pinned.operatorUrl + '/v1/info', expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it('does not read or write an unrelated operator cache or follow a replaced pinned record', async () => {
    expect(rememberWalletNetwork('wallet-a', unrelated)).toBe(false)
    localStorage.setItem(cacheKey(unrelated.operatorUrl), JSON.stringify(unrelated))
    fetcher.mockRejectedValueOnce(new Error('Arcade offline'))
    await expect(getWalletNetwork('wallet-a', unrelated.operatorUrl)).rejects.toThrow('Arcade offline')
    localStorage.setItem(cacheKey(pinned.operatorUrl), JSON.stringify(unrelated))
    fetcher.mockRejectedValueOnce(new Error('Arcade offline'))
    await expect(getWalletNetwork('wallet-a', unrelated.operatorUrl)).rejects.toThrow('does not match the MutinyNet deployment')
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/network', '/api/network'])
  })
})
