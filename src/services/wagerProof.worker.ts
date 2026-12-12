import { waitForQuicknetRound } from '@arkade-os/spellbook/quicknet'

// Treat the server as an untrusted proof courier. Only the pinned Quicknet key establishes a draw.
self.onmessage = async ({ data }: MessageEvent<number | { round: number; proofRecord: unknown }>) => {
  const { round, proofRecord } = typeof data === 'number' ? { round: data, proofRecord: undefined } : data
  try {
    const proof = await waitForQuicknetRound(round, { proofRecord, timeoutMs: 6000 })
    self.postMessage({ round: proof.round, verified: true, randomness: proof.randomness })
  } catch {
    self.postMessage({ round, verified: false })
  }
}
