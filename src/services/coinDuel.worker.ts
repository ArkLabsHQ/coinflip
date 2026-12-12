import { fetchRound, timeOfRound } from '@arkade-os/spellbook/quicknet'
import { duelSide, type DuelRoom } from './coinDuel'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// Pairing checks can take a full frame or more. Keep them off the game animation thread.
self.onmessage = async ({ data: room }: MessageEvent<DuelRoom>) => {
  try {
    if (!room.round) throw new Error('Missing round')
    const delay = timeOfRound(room.round) * 1000 - Date.now()
    if (delay > 30_000) throw new Error('Check the local clock')
    if (delay > 0) await wait(delay + 150)
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const proof = await fetchRound(room.round)
        self.postMessage(duelSide(room, proof.signature))
        return
      } catch {
        if (attempt < 3) await wait(400 * (attempt + 1))
      }
    }
  } catch { /* No result before proof verification. */ }
  self.postMessage(null)
}
