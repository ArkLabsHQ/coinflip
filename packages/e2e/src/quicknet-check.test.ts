import { arkade, ArkAddress, getAllNormalizedVtxos, SingleKey } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { quicknetCheck } from 'arkade-coinflip/dist/quicknet-check'
import { createTestWallet, fundWallet, regtest } from './helpers'
import { waitForIndexedResult } from './test-helpers/await-beacon-index'

it('checks Quicknet with a fixed return address and distinguishes a proof-free refund', async () => {
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(regtest.ark).hostname)
  const wallet = await createTestWallet(SingleKey.fromRandomBytes())
  let client: arkade.Arkade | undefined
  try {
    expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
    await fundWallet(wallet, 10_000)
    const indexer = wallet.indexerProvider
    client = await arkade.Arkade.connect({ arkade: wallet.arkProvider, indexer, network: wallet.network })
    const recipient = hex.encode(ArkAddress.decode(await wallet.getAddress()).pkScript)
    const check = quicknetCheck(client, recipient)
    const script = hex.encode(ArkAddress.decode(check.address).pkScript)
    for (const path of ['check', 'refund'] as const) {
      await wallet.send({ recipients: [{ address: check.address, amount: check.amount }] })
      const { txid, vout } = await waitForIndexedResult('probe funding', async () =>
        (await getAllNormalizedVtxos(indexer, [script], { spendableOnly: true })).find(c => c.value === check.amount))
      const point = { txid, vout }
      expect(await check.inspect(point)).toEqual({ status: 'funded' })
      if (path === 'refund') {
        const failed = jest.spyOn(wallet.arkProvider, 'submitTx').mockRejectedValueOnce(new Error('unsupported pubkey scheme'))
        await expect(check.submit(point, 'check')).rejects.toThrow('unsupported pubkey scheme')
        failed.mockRestore()
        expect(await check.inspect(point)).toEqual({ status: 'funded' })
      }
      const spend = await check.submit(point, path)
      const result = await waitForIndexedResult('probe return', async () => {
        const index = await check.inspect(point)
        return index.txid === spend ? index : undefined
      })
      expect(result.status).toBe(path === 'check' ? 'verified' : 'refunded')
      const returned = await indexer.getVtxos({ outpoints: [{ txid: spend, vout: 0 }], spendableOnly: false })
      expect(returned.vtxos[0]).toMatchObject({ value: check.amount, script: recipient })
      await expect(check.submit(point, path)).rejects.toThrow('no longer spendable')
    }
  } finally {
    await client?.dispose()
    await wallet.dispose()
  }
}, 120_000)
