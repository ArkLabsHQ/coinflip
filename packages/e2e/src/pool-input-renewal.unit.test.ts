import { DefaultVtxo, SettlementEventType, type SettlementEvent, SingleKey, Transaction, type NormalizedExtendedVirtualCoin, type VtxoReservation, type Wallet } from '@arkade-os/sdk'
import { openRenewalTransport, recoveredRenewalIntent } from 'arkade-coinflip/dist/pool-renewal-transport'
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
      getEventStream: async function* () { yield { type: SettlementEventType.StreamStarted, id: 'listening' } },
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

function pendingRegistration() {
  const { persistence } = interruptedBeforeRegister()
  let saved: PoolInputRenewalJournal | undefined
  persistence.load = async () => saved && structuredClone(saved)
  persistence.save = async journal => { saved = structuredClone(journal) }
  return persistence
}

async function within<T>(action: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const stuck = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Renewal still owns the worker')), 1500)
  })
  try { return await Promise.race([action, stuck]) } finally { clearTimeout(timer) }
}

it('returns control after a stuck registration, protects the coins and recovers its exact late reply once', async () => {
  const { wallet, plan, reserve, outpoints } = await fixture()
  const persistence = pendingRegistration()
  const deadline = new AbortController()
  let reply!: (id: string) => void
  const pending = new Promise<string>(resolve => { reply = resolve })
  const register = jest.spyOn(wallet.arkProvider, 'registerIntent').mockImplementationOnce(async () => {
    expect((await persistence.load())?.registrationAttempted).toBe(true)
    deadline.abort(new Error('Registration deadline'))
    return pending
  })
  const reservation = reserve(outpoints)
  await expect(within(renewPoolInputs(wallet, persistence, { plan, reservation, signal: deadline.signal }))).rejects.toThrow('Registration deadline')
  expect(reservation.release).not.toHaveBeenCalled()
  const original = (await persistence.load())!
  expect(original.intentId).toBeUndefined()
  await expect(renewPoolInputs(wallet, persistence)).rejects.toThrow('registration is unknown')
  reply('the-exact-id')
  await new Promise(resolve => setImmediate(resolve))
  expect(await persistence.load()).toEqual(original)
  const save = persistence.save
  // A stale journal with different registration terms cannot claim the reply.
  await save({ ...original, message: { ...original.message, expire_at: original.message.expire_at + 1 } })
  await expect(renewPoolInputs(wallet, persistence)).rejects.toThrow('registration is unknown')
  await save(original)
  persistence.save = async value => {
    await save(value)
    if (value.intentId) throw new Error('Stopped after saving recovered ID')
  }
  await expect(renewPoolInputs(wallet, persistence)).rejects.toThrow('Stopped after saving recovered ID')
  expect(await persistence.load()).toEqual({ ...original, intentId: 'the-exact-id' })
  expect(reservation.release).not.toHaveBeenCalled()
  expect(register).toHaveBeenCalledTimes(1)
})

it('never waits for stream cleanup to return after registration failed', async () => {
  const { wallet, plan, registerIntent } = await fixture()
  const persistence = pendingRegistration()
  let open!: () => void
  const block = new Promise<void>(resolve => { open = resolve })
  const close = jest.fn(async () => { await block; return { done: true as const, value: undefined } })
  const stream = (async function* () { yield { type: SettlementEventType.StreamStarted, id: 'ready' } as SettlementEvent; await block })()
  Object.assign(stream, { return: close })
  jest.spyOn(wallet.arkProvider, 'getEventStream').mockReturnValue(stream)
  registerIntent.mockRejectedValueOnce(new Error('Operator refused'))
  try {
    await expect(within(renewPoolInputs(wallet, persistence, { plan }))).rejects.toThrow('Operator refused')
    expect(close).toHaveBeenCalledTimes(1)
    await expect(renewPoolInputs(wallet, persistence)).rejects.toThrow('registration is unknown')
    expect(registerIntent).toHaveBeenCalledTimes(1)
  } finally { open() }
})

it.each([0, 1])('stops waiting on a silent event stream after %i events without registering again', async count => {
  const { wallet, plan, reserve, outpoints } = await fixture()
  const persistence = pendingRegistration()
  persistence.saveReplay = async () => true
  const stop = new AbortController()
  let unblock!: () => void
  const stalled = new Promise<void>(resolve => { unblock = resolve })
  const stream = (async function* () {
    if (count) yield { type: SettlementEventType.StreamStarted, id: 'connected' } as SettlementEvent
    else setImmediate(() => stop.abort(new Error('Event deadline')))
    await stalled
  })()
  const close = jest.spyOn(stream, 'return')
  jest.spyOn(wallet.arkProvider, 'getEventStream').mockReturnValue(stream)
  const register = jest.spyOn(wallet.arkProvider, 'registerIntent').mockResolvedValueOnce('accepted-intent')
  Object.assign(wallet, { createBatchHandler: () => {
    setImmediate(() => stop.abort(new Error('Event deadline')))
    return {}
  } })
  const reservation = reserve(outpoints)
  try {
    await expect(within(renewPoolInputs(wallet, persistence, { plan, reservation, signal: stop.signal }))).rejects.toThrow('Event deadline')
    expect((await persistence.load())?.intentId).toBe(count ? 'accepted-intent' : undefined)
    expect((await persistence.load())?.registrationAttempted).toBe(!!count)
    expect(reservation.release).toHaveBeenCalledTimes(count ? 0 : 1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledTimes(count)
  } finally { unblock() }
})

it.each(['ended', 'premature'] as const)('leaves registration retryable when the event stream is %s', async mode => {
  const { wallet, plan, registerIntent } = await fixture()
  const persistence = pendingRegistration()
  jest.spyOn(wallet.arkProvider, 'getEventStream').mockImplementationOnce(async function* () {
    if (mode === 'premature') yield { type: SettlementEventType.BatchStarted, id: 'foreign', batchExpiry: 1n, intentIdHashes: [] }
  })
  await expect(renewPoolInputs(wallet, persistence, { plan })).rejects.toThrow('did not confirm')
  expect((await persistence.load())?.registrationAttempted).toBe(false)
  expect(registerIntent).not.toHaveBeenCalled()
  await expect(renewPoolInputs(wallet, persistence)).rejects.toThrow('Unexpected registration')
  expect(registerIntent).toHaveBeenCalledTimes(1)
})

it.each([false, true])('hands off the same start through interrupted persistence, expired=%s', async expired => {
  const { wallet, plan } = await fixture()
  const hold = {}, journal = { ...await prepare(wallet, plan), registrationAttempted: true }
  const provider = wallet.arkProvider
  const stop = new AbortController()
  let delivered!: (id: string) => void
  const reply = new Promise<string>(resolve => { delivered = resolve })
  const register = jest.spyOn(provider, 'registerIntent').mockImplementationOnce(async () => {
    stop.abort(new Error('Stopped'))
    return reply
  })
  const streams = jest.spyOn(provider, 'getEventStream').mockImplementationOnce(async function* () {
    yield { type: SettlementEventType.StreamStarted, id: 'first' }
    yield { type: SettlementEventType.BatchStarted, id: 'saved', batchExpiry: 42n, intentIdHashes: [] }
  })
  jest.useFakeTimers()
  try {
    const first = openRenewalTransport(provider, ['scope'], hold, journal, stop.signal)
    await first.ready()
    await expect(first.register(journal)).rejects.toThrow('Stopped')
    first.close()
    delivered('accepted')
    await jest.advanceTimersByTimeAsync(5000)
    expect(recoveredRenewalIntent(hold, journal)).toBe('accepted')
    const foreign = openRenewalTransport(provider, ['different'], hold, journal)
    foreign.close()
    const second = openRenewalTransport(provider, ['scope'], hold, journal)
    expect(streams).toHaveBeenCalledTimes(2)
    second.close()
    await jest.advanceTimersByTimeAsync(expired ? 10_001 : 9000)
    const saved = { ...journal, intentId: 'accepted' }
    const last = openRenewalTransport(provider, ['scope'], hold, saved)
    try {
      last.checkJoin(saved)
      expect(streams).toHaveBeenCalledTimes(expired ? 3 : 2)
      expect((await last.events.next()).value?.id).toBe(expired ? 'listening' : 'saved')
      expect(register).toHaveBeenCalledTimes(1)
    } finally { last.close() }
    expect(jest.getTimerCount()).toBe(0)
  } finally { jest.useRealTimers() }
})

it('will not send after cancellation during the write of the registration marker', async () => {
  const { wallet, plan, registerIntent } = await fixture()
  const persistence = pendingRegistration()
  const save = persistence.save, controller = new AbortController()
  persistence.save = async journal => {
    await save(journal)
    if (journal.registrationAttempted) controller.abort(new Error('Marker cancelled'))
  }
  await expect(renewPoolInputs(wallet, persistence, { plan, signal: controller.signal })).rejects.toThrow('Marker cancelled')
  expect(registerIntent).not.toHaveBeenCalled()
  await expect(renewPoolInputs(wallet, persistence)).rejects.toThrow('registration is unknown')
})

it('requires durable permission before releasing an expired registration', async () => {
  const { wallet, plan, reserve, outpoints, registerIntent } = await fixture()
  const original = await prepare(wallet, plan)
  const journal = { ...original, registrationAttempted: true, intentId: 'original' }
  const persistence = pendingRegistration()
  await persistence.save(journal)
  const held = reserve(outpoints)
  restorePoolInputRenewalHolds(wallet, journal, held)
  const clock = jest.spyOn(Date, 'now').mockReturnValue((journal.message.expire_at + 601) * 1000)
  try {
    await expect(renewPoolInputs(wallet, persistence)).rejects.toThrow('durable abandonment')
    expect(held.release).not.toHaveBeenCalled()
    const denied = jest.fn(async () => { throw new Error('Finalization won the write') })
    await expect(renewPoolInputs(wallet, { ...persistence, abandon: denied })).rejects.toThrow('Finalization won')
    expect(denied).toHaveBeenCalledWith(journal)
    expect(held.release).not.toHaveBeenCalled()
    const abandon = jest.fn(async () => { expect(held.release).not.toHaveBeenCalled() })
    await expect(renewPoolInputs(wallet, { ...persistence, abandon })).rejects.toThrow('lapsed')
    expect(abandon).toHaveBeenCalledWith(journal)
    expect(held.release).toHaveBeenCalledTimes(1)
    expect(registerIntent).not.toHaveBeenCalled()
  } finally { clock.mockRestore() }
})

it('retains the exact committed inputs through index lag and resumes without another batch join', async () => {
  const { wallet, plan, reserve, outpoints, registerIntent } = await fixture()
  const journal = await prepare(wallet, plan)
  const pending = { ...journal, registrationAttempted: true, intentId: 'original', commitmentTxid: 'cc'.repeat(32) }
  const persistence = pendingRegistration()
  await persistence.save(pending)
  const held = reserve(outpoints)
  const readSession = jest.spyOn(persistence, 'loadSession')
  await expect(renewPoolInputs(wallet, persistence, { reservation: held })).rejects.toThrow('indexed outputs')
  const now = jest.spyOn(Date, 'now').mockReturnValue((journal.message.expire_at + 601) * 1000)
  try {
    await expect(renewPoolInputs(wallet, persistence)).rejects.toThrow('indexed outputs')
    expect(held.release).not.toHaveBeenCalled()
    expect(await persistence.load()).toEqual(pending)
    expect(registerIntent).not.toHaveBeenCalled()
    expect(readSession).not.toHaveBeenCalled()
  } finally { now.mockRestore() }
})

it('bounds abandoned index reads, ignores their late results and permits a fresh observation', async () => {
  const { wallet, plan, reserve, outpoints, registerIntent } = await fixture()
  const original = await prepare(wallet, plan)
  const journal = { ...original, registrationAttempted: true, intentId: 'original', commitmentTxid: 'cc'.repeat(32) }
  const persistence = pendingRegistration()
  await persistence.save(journal)
  const save = jest.spyOn(persistence, 'save')
  const held = reserve(outpoints)
  restorePoolInputRenewalHolds(wallet, journal, held)
  const provider = wallet.indexerProvider, get = provider.getVtxos.bind(provider)
  let release!: () => void
  const stuck = new Promise<void>(resolve => { release = resolve })
  const reads = jest.spyOn(provider, 'getVtxos')
  for (let i = 0; i < 2; i++) {
    const controller = new AbortController()
    reads.mockImplementationOnce(async opts => {
      controller.abort(new Error('Read interrupted'))
      await stuck
      return get(opts)
    })
    await expect(within(renewPoolInputs(wallet, persistence, { signal: controller.signal }))).rejects.toThrow('Read interrupted')
  }
  await expect(renewPoolInputs(wallet, persistence)).rejects.toThrow('Pool reads are busy')
  expect(reads).toHaveBeenCalledTimes(2)
  release()
  await Promise.all(reads.mock.results.map(call => call.value))
  await expect(renewPoolInputs(wallet, persistence)).rejects.toThrow('indexed outputs')
  expect(reads).toHaveBeenCalledTimes(3)
  expect(registerIntent).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(held.release).not.toHaveBeenCalled()
})

it('stops an unsubmitted renewal at a lost index read before signing and releases only its draft', async () => {
  const { wallet, plan, reserve, outpoints, registerIntent } = await fixture()
  const persistence = pendingRegistration()
  const controller = new AbortController(), held = reserve(outpoints)
  const sign = jest.spyOn(wallet, 'signInputsByWitnessScript')
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const read = jest.spyOn(wallet.indexerProvider, 'getVtxos').mockImplementationOnce(async () => {
    controller.abort(new Error('Index offline'))
    await pending
    return { vtxos: plan.inputs }
  })
  try {
    await expect(within(renewPoolInputs(wallet, persistence, { reservation: held, plan, signal: controller.signal }))).rejects.toThrow('Index offline')
    expect(held.release).toHaveBeenCalledTimes(1)
    const replacement = reserve(outpoints)
    release()
    await read.mock.results[0].value
    expect(sign).not.toHaveBeenCalled()
    expect(registerIntent).not.toHaveBeenCalled()
    expect(replacement.release).not.toHaveBeenCalled()
    expect(await persistence.load()).toBeUndefined()
  } finally { release() }
})
