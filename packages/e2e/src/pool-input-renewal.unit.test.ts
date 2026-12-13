import { DefaultVtxo, SingleKey, Transaction, type NormalizedExtendedVirtualCoin, type VtxoReservation, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { renewPoolInputs, restorePoolInputRenewalHolds, type PoolInputRenewalJournal,
  type PoolInputRenewalPersistence, type PoolInputRenewalPlan } from 'arkade-coinflip/dist/pool-input-renewal'
import type { PoolRenewalSessionJournal } from 'arkade-coinflip/dist/pool-renewal-session'

function interruptedBeforeRegister() {
  const interruption = new Error('Review closed before registration')
  let journal: PoolInputRenewalJournal | undefined
  let session: PoolRenewalSessionJournal | undefined
  const persistence: PoolInputRenewalPersistence = {
    load: async () => journal && structuredClone(journal),
    save: async next => {
      if (next.registrationAttempted) throw interruption
      journal = structuredClone(next)
    },
    loadSession: async () => session && structuredClone(session),
    saveSession: async (next, expected) => {
      if ((session?.revision ?? null) !== expected) return false
      session = structuredClone(next)
      return true
    },
    loadReplay: async () => undefined,
    saveReplay: async () => false,
  }
  return { persistence, interruption }
}

async function fixture() {
  const owner = SingleKey.fromHex('01'.repeat(32))
  const operator = SingleKey.fromHex('02'.repeat(32))
  const serverKey = await operator.xOnlyPublicKey()
  const script = new DefaultVtxo.Script({ pubKey: await owner.xOnlyPublicKey(), serverPubKey: serverKey,
    csvTimelock: { type: 'seconds', value: 1536n } })
  const address = script.address('tark', serverKey).encode()
  const parent = new Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true })
  parent.addInput({ txid: '11'.repeat(32), index: 0 })
  parent.addOutput({ script: script.pkScript, amount: 10_000n })
  const source = {
    txid: parent.id, vout: 0, value: 10_000, prevTx: parent.toBytes(), script: hex.encode(script.pkScript), tapTree: script.encode(),
    forfeitTapLeafScript: script.forfeit(), proofTapLeafScript: script.forfeit(), assets: [],
    createdAt: new Date(), expiresAt: new Date(Date.now() + 5_000_000),
    isSpent: false, isUnrolled: false, isSwept: false, isPreconfirmed: false, spentBy: '',
    commitmentTxIds: [], status: { confirmed: false },
  } as NormalizedExtendedVirtualCoin
  const outpoints = [{ txid: source.txid, vout: source.vout }]
  let held = false
  const reserve = jest.fn((points: typeof outpoints) => {
    if (held) throw new Error('Wallet source is reserved')
    expect(points).toEqual(outpoints)
    held = true
    let released = false
    const release = jest.fn(() => {
      if (released) return
      released = true
      held = false
    })
    return { outpoints, release }
  })
  const registerIntent = jest.fn(async () => { throw new Error('Unexpected registration') })
  const wallet = {
    getAddress: async () => address,
    getVtxos: async () => [source],
    getArkadeInfo: async () => ({ fees: { intentFee: { offchainInput: '10.0', offchainOutput: '5.0' } } }),
    reserveVtxos: reserve,
    signInputsByWitnessScript: (proof: Transaction) => owner.sign(proof),
    indexerProvider: { getVtxos: async () => ({ vtxos: [source] }) },
    arkProvider: {
      registerIntent,
      getEventStream: async function* () {},
    },
  } as unknown as Wallet
  const plan = { inputs: [source], address, outputSats: 9_985n, maximumFeeSats: 15n }
  return { wallet, plan, reserve, outpoints, registerIntent }
}

async function prepare(wallet: Wallet, plan: PoolInputRenewalPlan, reservation?: VtxoReservation) {
  const stopped = interruptedBeforeRegister()
  await expect(renewPoolInputs(wallet, stopped.persistence, { plan, reservation })).rejects.toBe(stopped.interruption)
  const journal = await stopped.persistence.load()
  expect(journal).toMatchObject({ registrationAttempted: false, status: 'pending' })
  return journal!
}

it('keeps the active reservation when an older proof for the same wallet coin arrives as confirmed', async () => {
  const { wallet, plan, reserve, outpoints, registerIntent } = await fixture()
  const earlier = await prepare(wallet, plan)
  const current = await prepare(wallet, plan)
  expect(current.sources).toEqual(earlier.sources)
  expect(current.proof).not.toBe(earlier.proof)

  const reservation = reserve(outpoints)
  restorePoolInputRenewalHolds(wallet, current, reservation)
  restorePoolInputRenewalHolds(wallet, { ...earlier, status: 'confirmed', commitmentTxid: 'aa'.repeat(32) })
  expect(reservation.release).not.toHaveBeenCalled()
  restorePoolInputRenewalHolds(wallet, { ...current, status: 'confirmed', commitmentTxid: 'bb'.repeat(32) })
  expect(reservation.release).toHaveBeenCalledTimes(1)
  expect(registerIntent).not.toHaveBeenCalled()
})

it('retains the active cleanup handle across a repeated restore of the same proof and reservation', async () => {
  const { wallet, plan, reserve, outpoints, registerIntent } = await fixture()
  const reservation = reserve(outpoints)
  const { persistence, interruption } = interruptedBeforeRegister()
  const save = persistence.save
  persistence.save = async journal => {
    if (journal.registrationAttempted) restorePoolInputRenewalHolds(wallet, journal, reservation)
    await save(journal)
  }
  await expect(renewPoolInputs(wallet, persistence, { plan, reservation })).rejects.toBe(interruption)
  expect(reservation.release).toHaveBeenCalledTimes(1)
  expect(registerIntent).not.toHaveBeenCalled()
})

it('preserves the current hold when a lost registration reply coincides with a missing journal read', async () => {
  const { wallet, plan, reserve, outpoints, registerIntent } = await fixture()
  const reservation = reserve(outpoints)
  const { persistence } = interruptedBeforeRegister()
  let saved: PoolInputRenewalJournal | undefined
  persistence.load = async () => saved
  persistence.save = async value => { saved = structuredClone(value) }
  registerIntent.mockImplementationOnce(async () => {
    expect(saved?.registrationAttempted).toBe(true)
    saved = undefined
    throw new Error('registration response lost')
  })
  await expect(renewPoolInputs(wallet, persistence, { plan, reservation })).rejects.toThrow('registration response lost')
  expect(reservation.release).not.toHaveBeenCalled()
  expect(() => reserve(outpoints)).toThrow('reserved')
  expect(registerIntent).toHaveBeenCalledTimes(1)
})

it('releases the new reservation if a reused wallet coin fails before registration', async () => {
  const { wallet, plan, reserve, outpoints, registerIntent } = await fixture()
  const earlier = await prepare(wallet, plan)
  const abandoned = reserve(outpoints)
  restorePoolInputRenewalHolds(wallet, earlier, abandoned)
  abandoned.release()

  const replacement = reserve(outpoints)
  const current = await prepare(wallet, plan, replacement)
  expect(current.proof).not.toBe(earlier.proof)
  expect(replacement.release).toHaveBeenCalledTimes(1)
  expect(registerIntent).not.toHaveBeenCalled()
})
