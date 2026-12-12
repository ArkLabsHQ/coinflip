import { waitForQuicknetRound } from '@arkade-os/spellbook/quicknet'

// Only the public round number leaves the page. A verified signature is
// independent of any wallet, admission, winner or settlement claim.
self.onmessage = async ({ data: round }: MessageEvent<number>) => {
  try {
    const proof = await waitForQuicknetRound(round, { timeoutMs: 6000 })
    self.postMessage({ round: proof.round, verified: true, randomness: proof.randomness })
  } catch {
    self.postMessage({ round, verified: false })
  }
}
