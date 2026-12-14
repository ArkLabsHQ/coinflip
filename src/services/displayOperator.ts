import type { Wallet } from '@arkade-os/sdk'

type Info = ReturnType<Wallet['getOperatorInfo']>
const reads = new WeakMap<Wallet, { started: number; reply: Info }>()

// For display only. Signing, routing and recovery connect to the live operator.
export function displayOperatorInfo(wallet: Wallet, fresh = false) {
  const started = performance.now()
  const last = reads.get(wallet)
  if (!fresh && last && started - last.started < 60_000) return last.reply
  const reply = wallet.getOperatorInfo({ requireLive: true })
  reads.set(wallet, { started, reply })
  void reply.catch(() => {
    if (reads.get(wallet)?.reply === reply) reads.delete(wallet)
  })
  return reply
}
