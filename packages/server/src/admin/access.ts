import { compare } from 'bcryptjs'
import type { RequestHandler } from 'express'

// Dokploy's app-wide security setting would also challenge the public game port.
// Protect every route on the separate admin listener, including future routes.
export function adminAccess(host: string, encoded?: string): RequestHandler {
  const local = ['127.0.0.1', '::1'].includes(host)
  const entry = Buffer.from(encoded?.trim() || '', 'base64').toString('utf8')
  const match = /^([^:\s]+):(\$2[aby]\$\d\d\$[./a-zA-Z0-9]{53})$/.exec(entry)
  if ((!local || encoded) && !match) {
    throw new Error('Set ADMIN_BASIC_AUTH_B64 to a base64-encoded user:bcrypt entry before exposing admin')
  }
  let pending = 0
  return async (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' })
    if (match) {
      const basic = /^Basic ([a-z0-9+/]+=*)$/i.exec(req.get('authorization') || '')
      const supplied = Buffer.from(basic?.[1] || '', 'base64').toString('utf8')
      let accepted = false
      if (supplied.startsWith(match[1] + ':')) {
        if (pending >= 4) {
          res.set('Retry-After', '1').sendStatus(429)
          return
        }
        pending++
        try { accepted = await compare(supplied.slice(match[1].length + 1), match[2]) }
        catch { accepted = false }
        finally { pending-- }
      }
      if (!accepted) {
        res.set('WWW-Authenticate', 'Basic realm="CoinFlip operator", charset="UTF-8"').sendStatus(401)
        return
      }
    }
    if (req.method === 'POST' && !req.is('application/json')) {
      res.status(415).json({ error: 'Use a JSON request.' })
      return
    }
    if (req.method === 'POST' && req.get('sec-fetch-site') && req.get('sec-fetch-site') !== 'same-origin') {
      res.sendStatus(403)
      return
    }
    next()
  }
}
