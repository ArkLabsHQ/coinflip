import express from 'express'
import { hashSync } from 'bcryptjs'
import request from 'supertest'
import { adminAccess } from 'arkade-coinflip-server/dist/admin/access.js'

const username = 'test'
const password = 'local:only'
const secret = Buffer.from(username + ':' + hashSync(password, 4)).toString('base64')
const admin = (host: string, entry?: string) => {
  const app = express()
  app.use(adminAccess(host, entry))
  app.use((_req, res) => res.sendStatus(204))
  return app
}

it('only allows a missing entry for a local listener', async () => {
  expect(() => admin('0.0.0.0')).toThrow('ADMIN_BASIC_AUTH_B64')
  expect(() => admin('::', 'invalid')).toThrow('ADMIN_BASIC_AUTH_B64')
  await request(admin('127.0.0.1')).get('/').expect(204)
  await request(admin('127.0.0.1', secret)).get('/').expect(401)
})

it('challenges the console and every admin API route with the configured bcrypt entry', async () => {
  const app = admin('0.0.0.0', secret)
  for (const path of ['/', '/api/wallet', '/api/admin/beacon', '/future']) {
    await request(app).get(path).expect('WWW-Authenticate', /^Basic /).expect('Cache-Control', 'no-store').expect(401)
  }
  await request(app).get('/').auth(username, 'incorrect').expect(401)
  await request(app).get('/').auth(username, password).expect(204)
  await request(app).post('/api/wallet/settle').auth(username, password).expect(415)
  await request(app).post('/api/wallet/settle').auth(username, password).set('Sec-Fetch-Site', 'cross-site').send({}).expect(403)
  await request(app).post('/api/wallet/settle').auth(username, password).set('Sec-Fetch-Site', 'same-origin').send({}).expect(204)
})
