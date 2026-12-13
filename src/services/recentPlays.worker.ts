import { verifyTableReceipt, type FlipReceipt } from 'arkade-coinflip/beacon-receipt'
import type { DrandChain } from './drandChain'

export interface ReceiptCheck {
  revision: number
  edgeBps: number
  drand?: DrandChain
  rows: FlipReceipt[]
}

export interface CheckedPlays {
  revision: number
  accepted: FlipReceipt[]
  done: boolean
}

self.onmessage = ({ data: { revision, edgeBps, rows, drand } }: MessageEvent<ReceiptCheck>) => {
  let accepted: FlipReceipt[] = []
  let first = true
  for (const [index, item] of rows.entries()) {
    if (verifyTableReceipt(item, edgeBps, drand)) accepted.push(item)
    const done = index === rows.length - 1
    if (done || (first && accepted.length) || accepted.length === 6) {
      self.postMessage({ revision, accepted, done } satisfies CheckedPlays)
      first = false
      accepted = []
    }
  }
}
