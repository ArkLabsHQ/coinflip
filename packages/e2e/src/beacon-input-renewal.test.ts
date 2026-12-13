import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { base64, hex } from '@scure/base'
import { ArkAddress, Estimator, Extension, RestOperatorProvider, SettlementEventType, SingleKey, Transaction, toOffchainInputFeeParams,
  type NormalizedExtendedVirtualCoin, type Wallet } from '@arkade-os/sdk'
import { bootstrapPool, readPoolState, type PoolBootstrapJournal } from 'arkade-coinflip/dist/pool-game-vault'
import { readPoolInputRenewalReceipt, renewPoolInputs, restorePoolInputRenewalHolds, type PoolInputRenewalJournal, type PoolInputRenewalPersistence } from 'arkade-coinflip/dist/pool-input-renewal'
import type { PoolRenewalSessionJournal } from 'arkade-coinflip/dist/pool-renewal-session'
import { poolBatchFinalizationId, type PoolBatchReplayJournal } from 'arkade-coinflip/dist/pool-batch-replay'
import { delayRegistrationThroughBatchStart } from './delayed-registration'
import { createTestWallet, fundWallet, regtest, sleep } from './helpers'

const { ark: ARK, prefix, project } = regtest
it('renews real wallet-owned shares without issuance and returns its sponsor as separate spendable bitcoin', async () => {
  expect((await new RestOperatorProvider(ARK).getInfo()).network).toBe('regtest')
  const container = prefix + 'arkd'
  expect(execFileSync('docker', ['inspect', container, '--format', '{{index .Config.Labels "com.docker.compose.project"}}'], { encoding: 'utf8' }).trim()).toBe(project)
  const directory = join(process.env.COINFLIP_TEST_OUTPUT_DIR || tmpdir(), `pool-input-renewal-${randomUUID()}`)
  mkdirSync(directory, { recursive: true })
  const load = <T>(name: string): T | undefined => existsSync(join(directory, name)) ? JSON.parse(readFileSync(join(directory, name), 'utf8')) as T : undefined
  const save = (name: string, value: unknown) => { writeFileSync(join(directory, `${name}.next`), JSON.stringify(value)); renameSync(join(directory, `${name}.next`), join(directory, name)) }
  const revision = <T extends { revision: number }>(name: string, value: T, expected: number | null): boolean => {
    if ((load<T>(name)?.revision ?? null) !== expected) return false
    save(name, value); return true
  }
  let failPreparedAcknowledgement = true, failAfterSavedNonces = true
  const persistence: PoolInputRenewalPersistence = {
    load: async () => load<PoolInputRenewalJournal>('intent.json'), save: async value => {
      save('intent.json', value)
      if (failPreparedAcknowledgement && !value.registrationAttempted) { failPreparedAcknowledgement = false; throw new Error('Lost prepared renewal journal acknowledgement') }
    },
    loadSession: async () => load<PoolRenewalSessionJournal>('session.json'), saveSession: async (value, expected) => revision('session.json', value, expected),
    loadReplay: async () => load<PoolBatchReplayJournal>('replay.json'), saveReplay: async (value, expected) => {
      const accepted = revision('replay.json', value, expected), nonces = Object.keys(load<PoolRenewalSessionJournal>('session.json')?.nonces ?? {})
      const observed = new Set(value.events.filter(event => event.type === SettlementEventType.TreeNonces).map(event => event.txid))
      if (accepted && failAfterSavedNonces && nonces.length && nonces.every(id => observed.has(id))) {
        failAfterSavedNonces = false; throw new Error('Lost aggregate nonce journal acknowledgement')
      }
      return accepted
    },
  }
  const identity = SingleKey.fromRandomBytes(), wallets: Wallet[] = []
  try {
    let wallet = await createTestWallet(identity); wallets.push(wallet)
    await fundWallet(wallet, 200_000)
    const { descriptor } = await bootstrapPool(wallet, { name: 'Native asset renewal proof', initialNavSats: '100000', beacon: { games: 2, depositFeeBps: 50, withdrawalFeeBps: 75 },
      minHouseEdgeBps: 100, maxStakeBps: 1000, network: 'regtest', operatorUrl: ARK }, {
      load: async () => load<PoolBootstrapJournal>('bootstrap.json'), save: async value => save('bootstrap.json', value),
    })
    const member = await waitCoin(wallet, coin => coin.value === 330 && coin.assets?.length === 1 && coin.assets[0].assetId === descriptor.shareAssetId)
    const sponsor = await waitCoin(wallet, coin => !coin.assets?.length && coin.value > 50_000)
    const before = await readPoolState(wallet, descriptor), address = await wallet.getAddress(), inputs = [member, sponsor]
    const sourceShares = member.assets![0].amount, total = inputs.reduce((sum, coin) => sum + BigInt(coin.value), 0n)
    const info = await wallet.getArkadeInfo({ requireLive: true }), estimator = new Estimator(info.fees.intentFee), script = hex.encode(ArkAddress.decode(address).pkScript)
    let fee = 0n
    for (let attempt = 0; attempt < 16; attempt++) {
      const next = BigInt(estimator.evaluate(inputs.map(toOffchainInputFeeParams), [], [{ script, amount: 330n }, { script, amount: total - fee - 330n }], []).satoshis)
      if (next === fee) break
      fee = next
    }
    const initialRegister = jest.spyOn(wallet.arkProvider, 'registerIntent')
    const plan = { inputs, address, outputSats: total - fee, maximumFeeSats: fee }
    // A previous review signed these exact inputs, but never registered.
    // Its owner releases the SDK reservation outside the renewal library.
    const abandoned: PoolInputRenewalPersistence = {
      ...persistence,
      load: async () => load<PoolInputRenewalJournal>('abandoned.json'),
      save: async value => {
        if (value.registrationAttempted) throw new Error('Review cancelled before registration')
        save('abandoned.json', value)
      },
      loadSession: async () => load<PoolRenewalSessionJournal>('abandoned-session.json'),
      saveSession: async (value, expected) => revision('abandoned-session.json', value, expected),
    }
    await expect(renewPoolInputs(wallet, abandoned, { plan })).rejects.toThrow('Review cancelled before registration')
    const prior = (await abandoned.load())!
    const points = inputs.map(({ txid, vout }) => ({ txid, vout }))
    const retired = wallet.reserveVtxos(points)
    restorePoolInputRenewalHolds(wallet, prior, retired)
    retired.release()

    const replacement = wallet.reserveVtxos(points)
    const released = jest.spyOn(replacement, 'release')
    await expect(renewPoolInputs(wallet, persistence, { plan, reservation: replacement })).rejects.toThrow('Lost prepared renewal journal acknowledgement')
    expect(initialRegister).not.toHaveBeenCalled()
    expect(released).toHaveBeenCalledTimes(1)
    const current = (await persistence.load())!
    expect(current.proof).not.toBe(prior.proof)
    const preparedTxid = Transaction.fromPSBT(base64.decode(current.proof)).id
    const available = wallet.reserveVtxos(points)
    available.release()
    await wallet.dispose(); wallets.splice(wallets.indexOf(wallet), 1)
    wallet = await createTestWallet(identity); wallets.push(wallet)
    await waitCoin(wallet, coin => coin.txid === member.txid && coin.vout === member.vout)
    const registration = delayRegistrationThroughBatchStart(wallet.arkProvider, 'Registration reply delayed')
    try {
      await expect(renewPoolInputs(wallet, persistence, { signal: registration.signal })).rejects.toThrow('Registration reply delayed')
      expect((await persistence.load())!.registrationAttempted).toBe(true)
      expect((await persistence.load())!.intentId).toBeUndefined()
      expect(() => wallet.reserveVtxos(points)).toThrow()
      await expect(renewPoolInputs(wallet, persistence)).rejects.toThrow('registration is unknown')
      const acceptedId = await registration.deliverAfterBatchStart()
      expect((await persistence.load())!.intentId).toBeUndefined()
      await expect(renewPoolInputs(wallet, persistence)).rejects.toThrow('Lost aggregate nonce journal acknowledgement')
      expect(registration.submitted).toHaveBeenCalledTimes(1)
      expect(registration.subscription).toHaveBeenCalledTimes(1)
      expect((await persistence.load())!.intentId).toBe(acceptedId)
    } finally { registration.close() }
    const registeredId = (await persistence.load())!.intentId, savedNonces = Object.values(load<PoolRenewalSessionJournal>('session.json')!.nonces).map(value => value.publicNonce)
    expect(registeredId).toBeTruthy()
    await wallet.dispose(); wallets.splice(wallets.indexOf(wallet), 1)
    wallet = await createTestWallet(identity); wallets.push(wallet)
    const resumedRegistration = jest.spyOn(wallet.arkProvider, 'registerIntent')
    await waitCoin(wallet, coin => coin.txid === member.txid && coin.vout === member.vout)
    // Delay the real commitment read after the batch handler has finished.
    // The next observer must finish with the very same registration and proof.
    const index = wallet.indexerProvider, getCommitment = index.getCommitmentTx.bind(index)
    const observer = new AbortController()
    let releaseIndex!: () => void
    const blocked = new Promise<void>(resolve => { releaseIndex = resolve })
    const lag = jest.spyOn(index, 'getCommitmentTx')
    let pendingBeforeAck: PoolInputRenewalJournal | undefined
    const afterCommit: PoolInputRenewalPersistence = { ...persistence, save: async value => {
      if (value.commitmentTxid && value.status === 'pending') pendingBeforeAck = await persistence.load()
      await persistence.save(value)
      if (value.commitmentTxid && value.status === 'pending') {
        lag.mockImplementationOnce(async id => {
          const result = await getCommitment(id)
          observer.abort(new Error('Delayed wallet commitment read'))
          await blocked
          return result
        })
      }
    } }
    try {
      await expect(renewPoolInputs(wallet, afterCommit, { signal: observer.signal })).rejects.toThrow('Delayed wallet commitment read')
      const committed = (await persistence.load())!
      expect(committed.status).toBe('pending')
      expect(committed.commitmentTxid).toBeTruthy()
      expect(committed.intentId).toBe(registeredId)
      expect(() => wallet.reserveVtxos(points)).toThrow()
      const receipt = await renewPoolInputs(wallet, persistence)
      expect(receipt.commitmentTxid).toBe(committed.commitmentTxid)
      expect((await persistence.load())!.status).toBe('confirmed')
      expect(resumedRegistration).not.toHaveBeenCalled()
    } finally {
      releaseIndex()
      await Promise.all(lag.mock.results.map(call => call.value))
      lag.mockRestore()
    }
    const receipt = await readPoolInputRenewalReceipt(wallet, (await persistence.load())!)
    if (!receipt) throw new Error('Missing wallet renewal after the delayed index returned')
    expect(resumedRegistration).not.toHaveBeenCalled(); expect(receipt.intentId).toBe(registeredId)
    expect(Object.values(load<PoolRenewalSessionJournal>('session.json')!.nonces).map(value => value.publicNonce)).toEqual(savedNonces)
    expect(receipt.proofTxid).toBe(preparedTxid)
    expect(receipt.assets).toEqual([{ assetId: descriptor.shareAssetId, amount: String(sourceShares) }])
    expect(receipt.outputs).toHaveLength(2)
    expect(receipt.outputs.map(value => value.valueSats)).toEqual(['330', String(total - fee - 330n)])
    expect(receipt.outputs[1].assets).toEqual([])
    const journal = (await persistence.load())!, proof = Transaction.fromPSBT(base64.decode(journal.proof)), groups = Extension.fromTx(proof).getAssetPacket()!.groups
    expect(groups).toHaveLength(1); expect(groups[0].isIssuance()).toBe(false); expect(groups[0].isReissuance()).toBe(false)
    expect(groups[0].controlAsset).toBeNull(); expect(groups[0].inputs[0].amount).toBe(sourceShares)
    expect(groups[0].outputs[0].amount).toBe(sourceShares)
    expect(journal.status).toBe('confirmed')
    const renewed = await waitCoin(wallet, coin => coin.txid === receipt.outputs[0].outpoint.txid && coin.vout === receipt.outputs[0].outpoint.vout)
    expect(renewed.assets).toEqual(member.assets)
    expect(renewed.commitmentTxIds).toContain(receipt.commitmentTxid)
    expect(renewed.expiresAt!.getTime()).toBeGreaterThan(member.expiresAt!.getTime())
    const plain = await waitCoin(wallet, coin => coin.txid === receipt.outputs[1].outpoint.txid && coin.vout === receipt.outputs[1].outpoint.vout)
    expect(plain.assets ?? []).toHaveLength(0)
    const after = (await readPoolState(wallet, descriptor))!
    expect(after.outpoint).toEqual(before!.outpoint)
    await wallet.dispose(); wallets.splice(wallets.indexOf(wallet), 1)
    const restored = await createTestWallet(identity); wallets.push(restored)
    const spy = jest.spyOn(restored.arkProvider, 'registerIntent')
    expect(await renewPoolInputs(restored, persistence)).toEqual(receipt)
    expect(await readPoolInputRenewalReceipt(restored, journal)).toEqual(receipt)
    expect(spy).not.toHaveBeenCalled()
    const afterFinalization = (await persistence.loadReplay())!
    expect(poolBatchFinalizationId(afterFinalization, registeredId)).toBe(receipt.commitmentTxid)
    const beforeAck = afterFinalization.events.filter(event => event.type !== SettlementEventType.BatchFinalized)
    expect(beforeAck[beforeAck.length - 1]?.type).toBe(SettlementEventType.BatchFinalization)
    const unknown = { ...afterFinalization, revision: beforeAck.length, events: beforeAck }
    const abandon = jest.fn(async () => {})
    let old = pendingBeforeAck!
    expect(old.commitmentTxid).toBeUndefined()
    const interrupted: PoolInputRenewalPersistence = { ...persistence, load: async () => old, loadReplay: async () => unknown,
      save: async value => { old = structuredClone(value) }, abandon }
    const walletIndex = restored.indexerProvider.getVtxos.bind(restored.indexerProvider)
    const hidden = jest.spyOn(restored.indexerProvider, 'getVtxos')
    const clock = jest.spyOn(Date, 'now').mockReturnValue((old.message.expire_at + 601) * 1000)
    try {
      hidden.mockImplementationOnce(async opts => {
        const result = await walletIndex(opts)
        return { ...result, vtxos: [] }
      })
      await expect(renewPoolInputs(restored, interrupted)).rejects.toThrow('reached finalization')
      expect(() => restored.reserveVtxos(points)).toThrow()
      expect(abandon).not.toHaveBeenCalled()
      expect(old.commitmentTxid).toBeUndefined()
    } finally { clock.mockRestore(); hidden.mockRestore() }
    expect(await renewPoolInputs(restored, interrupted)).toEqual(receipt)
    expect(old.status).toBe('confirmed')
    expect(spy).not.toHaveBeenCalled()
    console.info('[pool-input-renewal-proof]', JSON.stringify({ proofTxid: receipt.proofTxid, commitmentTxid: receipt.commitmentTxid,
      returnedSats: receipt.outputSats, shares: String(sourceShares), carrier: receipt.outputs[0].valueSats, plainSats: receipt.outputs[1].valueSats,
      expiresBefore: member.expiresAt!.getTime(), expiresAfter: renewed.expiresAt!.getTime(), restored: true, aggregateNonceRestart: true }))
  } finally { for (const wallet of wallets) await wallet.dispose() }
}, 240_000)

async function waitCoin(wallet: Wallet, predicate: (coin: NormalizedExtendedVirtualCoin) => boolean): Promise<NormalizedExtendedVirtualCoin> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const coin = (await wallet.getSpendableVtxos({ requireSynced: true })).find(predicate)
    if (coin) return coin
    await sleep(500)
  }
  throw new Error('Expected wallet output is not indexed and spendable')
}
