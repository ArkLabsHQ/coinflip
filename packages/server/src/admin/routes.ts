import { Router, type RequestHandler } from 'express'
import { AdminWork } from '../shutdown.js'
import path from 'node:path'
import type { Wallet } from '@arkade-os/sdk'

export const dashboard: RequestHandler = (_req, res) => {
  res.set('Cache-Control', 'no-store').sendFile(path.join(__dirname, 'dashboard.html'))
}

export function createAdminRoutes(wallet: Wallet, work = new AdminWork()) {
  const admin = Router()
  let settling = false
  admin.get('/api/wallet', work.handle(async (_req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const [address, boardingAddress, balance] = await Promise.all([
        wallet.getAddress(), wallet.getBoardingAddress(), wallet.getBalance(),
      ])
      res.json({
        network: wallet.network.name, address, boardingAddress,
        balance: { available: balance.available, boarding: balance.boarding },
      })
    } catch { res.status(503).json({ error: 'Unable to read the vault wallet.' }) }
  }))
  admin.post('/api/wallet/settle', work.handle(async (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (!req.is('application/json')) {
      res.status(415).json({ error: 'Send settlement requests as JSON.' })
      return
    }
    if (settling) {
      res.status(409).json({ error: 'A deposit is already settling.' })
      return
    }
    settling = true
    try {
      if (!(await wallet.getBalance()).boarding.confirmed) {
        res.status(409).json({ error: 'Waiting for a confirmed deposit.' })
        return
      }
      res.json({ txid: await wallet.settle() })
    } catch (error) {
      // The SDK can see a mined deposit before it has a selectable input. Never
      // suggest a retry for an ambiguous submission failure.
      if (error instanceof Error && error.message === 'No inputs found') {
        res.status(409).json({ code: 'BOARDING_INDEX_PENDING', error: 'No eligible deposit yet. Check the balance before retrying.' })
      } else res.status(503).json({ error: 'Deposit settlement unavailable. Check the balance before retrying.' })
    }
    finally { settling = false }
  }))
  return admin
}
