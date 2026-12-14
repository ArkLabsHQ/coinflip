import { afterEach, expect, it, vi } from 'vitest'
import { EsploraProvider } from '@arkade-os/sdk'
import { WalletExplorer } from './walletExplorer'

afterEach(() => { vi.restoreAllMocks() })

it('shares overlapping address histories without persisting results or crossing wallets', async () => {
  const load = vi.spyOn(EsploraProvider.prototype, 'getTransactions').mockResolvedValue([])
  const explorer = new WalletExplorer('http://localhost')
  const first = ['a', 'b', 'c'].map(address => explorer.getTransactions(address))
  const second = ['a', 'b', 'c', 'd', 'e'].map(address => explorer.getTransactions(address))
  const other = new WalletExplorer('http://localhost').getTransactions('a')
  expect(load).toHaveBeenCalledTimes(6)
  await Promise.all([...first, ...second, other])
  expect(await first[0]).not.toBe(await second[0])
  await explorer.getTransactions('a')
  expect(load).toHaveBeenCalledTimes(7)
})

it('clears a failed request and keeps boarding coin reads independent', async () => {
  const history = vi.spyOn(EsploraProvider.prototype, 'getTransactions')
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValue([])
  const coins = vi.spyOn(EsploraProvider.prototype, 'getCoins').mockResolvedValue([])
  const explorer = new WalletExplorer('http://localhost')
  const first = explorer.getTransactions('a')
  const second = explorer.getTransactions('a')
  await expect(first).rejects.toThrow('offline')
  await expect(second).rejects.toThrow('offline')
  await expect(explorer.getTransactions('a')).resolves.toEqual([])
  expect(history).toHaveBeenCalledTimes(2)
  await Promise.all([explorer.getCoins('a'), explorer.getCoins('a')])
  expect(coins).toHaveBeenCalledTimes(2)
})
