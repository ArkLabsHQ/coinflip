import { createHash } from 'node:crypto'
import { futureBeaconRound, sameFlipReceipt, settlementDelayed, timeOfBeaconRound } from 'arkade-coinflip/dist/beacon-market.js'
import { drawFlip, encodeTicket, verifyArcadeRound, verifyFlipReceipt, verifyTableReceipt } from 'arkade-coinflip/dist/beacon-receipt.js'

// Published evmnet vector from Kukks/Arkade-Heroes packages/beacon/vectors/evmnet.json at 2085b04.
const evmnet = {
  round: 22936000,
  signature: '0da66d02924dc2a9ae06fe60b5239afba88d0d839fab40c57f40d0f56336fa220d4619940f87043a239eb80bc266c12606cbc158fc34f2d46f685f393f595f32',
  randomness: '41253a3690000c41f24d91ccd8918c299638b51971831d0c5d5a89b8b9f794a1',
}
const evmnetHash = '04f1e9062b8a81f848fded9c12306733282b2727ecced50032187751166ec8c3'
const quicknetHash = '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971'
const quicknet = {
  round: 34739869,
  signature: 'b4e8d7936bbd0a2b935855bc4bff29855c95ad2e4ec86d19474f959e518af12227cbf88be4cdd70c22d7752ed4e22438',
}
const drawTime = 1796329072

describe('Arcade drand selection', () => {
  it('uses the pinned chain epoch for admission and delay detection', () => {
    expect(timeOfBeaconRound(evmnet.round, 'evmnet')).toBe(drawTime)
    expect(timeOfBeaconRound(evmnet.round)).toBe(1761611364)
    expect(futureBeaconRound(drawTime - 2, 1, 'evmnet')).toBe(evmnet.round)
    expect(futureBeaconRound(drawTime - 2, 2, 'evmnet')).toBe(evmnet.round + 1)
    expect(settlementDelayed(evmnet.round, drawTime * 1000 + 11_999, 'evmnet')).toBe(false)
    expect(settlementDelayed(evmnet.round, drawTime * 1000 + 12_000, 'evmnet')).toBe(true)
  })

  it('checks the public proof, draw domain and exact table terms', () => {
    const script = Buffer.concat([Buffer.of(0x51, 0x20), Buffer.alloc(32, 0x22)])
    const ticket = Buffer.from(encodeTicket(script, 500, 'heads', drawTime + 30, Buffer.alloc(16, 0x43)))
    const edgeBps = 100, slot = 4, proof = Buffer.from(evmnet.signature, 'hex')
    const roll = createHash('sha256').update('coinflip/evmnet/v1')
      .update(proof).update(ticket).update(Buffer.of(slot)).digest()[0] % 64
    const draw = drawFlip(proof, ticket, slot, edgeBps, 'evmnet')
    expect(draw.roll).toBe(roll)
    expect(draw.payoutSats).toBe(roll % 2 === 0 ? 990 : 0)
    expect(() => drawFlip(proof, ticket, slot, edgeBps)).toThrow('Invalid draw parameters')

    const receipt = {
      ...evmnet, drand: 'evmnet' as const, txid: '22'.repeat(32), orderTxid: '33'.repeat(32),
      slot, edgeBps, ticketHex: ticket.toString('hex'), code: draw.code, roll: draw.roll,
      payoutSats: draw.payoutSats, stakeSats: draw.stakeSats, side: draw.side, result: draw.result,
    }
    expect(verifyFlipReceipt(receipt)).toBe(true)
    expect(verifyFlipReceipt({ ...receipt, round: receipt.round + 1 })).toBe(false)
    expect(verifyFlipReceipt({ ...receipt, drand: undefined })).toBe(false)
    expect(verifyTableReceipt(receipt, edgeBps, 'evmnet')).toBe(true)
    expect(verifyTableReceipt(receipt, edgeBps)).toBe(false)
    expect(verifyTableReceipt(receipt, edgeBps + 1, 'evmnet')).toBe(false)
    expect(sameFlipReceipt(receipt, { ...receipt, drand: undefined })).toBe(false)
    expect(verifyArcadeRound(quicknet.round, quicknet.signature, 'evmnet')).toBe(false)
    expect(verifyArcadeRound(quicknet.round, quicknet.signature)).toBe(true)
  })

  it('reverifies persisted proofs against the requested chain before using them', async () => {
    await jest.isolateModulesAsync(async () => {
      const { readArcadeRound } = await import('arkade-coinflip/dist/beacon-receipt.js')
      const { round, signature } = evmnet
      const fetch = jest.fn(async () => Response.json(evmnet))
      const wrongChain = { version: 1, round, signature, chainHash: quicknetHash }
      const proofStore = { load: jest.fn(async () => wrongChain), save: jest.fn(async () => undefined) }
      const options = { fetch, proofStore, relays: ['https://drand.example'] }
      await expect(readArcadeRound(round, options, 'evmnet')).resolves.toEqual(evmnet)
      expect(fetch).toHaveBeenCalledWith(
        `https://drand.example/${evmnetHash}/public/${round}`, expect.objectContaining({ signal: expect.any(AbortSignal) }),
      )
      expect(proofStore.save).toHaveBeenCalledWith({ version: 1, round, signature, chainHash: evmnetHash })
      await expect(readArcadeRound(round, options)).rejects.toThrow('No verified Quicknet proof')
      expect(fetch).toHaveBeenLastCalledWith(
        `https://drand.example/${quicknetHash}/public/${round}`, expect.objectContaining({ signal: expect.any(AbortSignal) }),
      )
      expect(proofStore.save).toHaveBeenCalledTimes(1)
    })
  })
})
