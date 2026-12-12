import { waitForQuicknetRound } from '@arkade-os/spellbook/quicknet'
import { duelSide, type DuelRoom } from './coinDuel'

// Pairing checks can take a full frame or more. Keep them off the game animation thread.
self.onmessage = async ({ data: room }: MessageEvent<DuelRoom>) => {
  try {
    if (!room.round) throw new Error('Missing round')
    const proof = await waitForQuicknetRound(room.round)
    self.postMessage(duelSide(room, proof.signature))
    return
  } catch { /* No result before proof verification. */ }
  self.postMessage(null)
}
