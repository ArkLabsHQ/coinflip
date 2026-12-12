import { Router } from 'express'
import path from 'node:path'
import type { Wallet } from '@arkade-os/sdk'

export function createAdminRoutes(wallet: Wallet) {
  const admin = Router()
  let settling = false
  admin.get('/', (_req, res) => {
    res.set('Cache-Control', 'no-store').sendFile(path.join(__dirname, 'dashboard.html'))
  })
  admin.get('/api/wallet', async (_req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const [address, boardingAddress, balance] = await Promise.all([
        wallet.getAddress(), wallet.getBoardingAddress(), wallet.getBalance(),
      ])
      const executorConfigured = Boolean(process.env.BEACON_EXECUTOR_URL?.trim() &&
        process.env.BEACON_EXECUTOR_ADMIN_URL?.trim())
      res.json({
        network: wallet.network.name, address, boardingAddress, executorConfigured,
        balance: { available: balance.available, boarding: balance.boarding },
      })
    } catch { res.status(503).json({ error: 'Unable to read the vault wallet.' }) }
  })
  admin.post('/api/wallet/settle', async (req, res) => {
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
    } catch { res.status(503).json({ error: 'Deposit settlement unavailable. Check the balance before retrying.' }) }
    finally { settling = false }
  })
  return admin
}
