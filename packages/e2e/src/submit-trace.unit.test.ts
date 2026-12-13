import { channel } from 'node:diagnostics_channel'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ArkError, RestOperatorProvider } from '@arkade-os/sdk'
import { traceKeeperSubmit } from 'arkade-coinflip-server/dist/beacon/submit-trace.js'

const ray1 = 'abcdef0123456789'
const ray2 = '0123456789abcdef'
const path = '/v1/tx/submit'
const rejected = JSON.stringify({ message: 'INVALID_ARK_PSBT (1): unsupported pubkey scheme' })

const servers: Server[] = []
async function listen(handler: RequestListener) {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })))
})

it('associates concurrent SDK rejections with the exact request and removes its listeners', async () => {
  const other = await listen((_request, response) => {
    response.writeHead(400, { 'CF-Ray': '9999999999999999-CDG' }).end(rejected)
  })
  const operator = await listen((request, response) => {
    let body = ''
    request.on('data', chunk => { body += String(chunk) })
    request.on('end', () => {
      const first = request.method === 'POST' && request.url === path && JSON.parse(body).signedArkTx === 'first'
      const ray = first ? ray1 : ray2
      setTimeout(() => response.writeHead(400, { 'CF-Ray': ray + '-CDG' }).end(rejected), first ? 20 : 0)
    })
  })
  const observed = [channel('undici:request:create'), channel('undici:request:headers')]
  const before = observed.map(item => item.hasSubscribers)
  const provider = new RestOperatorProvider(operator)
  const first = jest.fn(), second = jest.fn()
  async function send(ark: string) {
    await (await fetch(other + path, { method: 'POST' })).text()
    await (await fetch(operator + path + '?irrelevant', { method: 'POST', body: '{}' })).text()
    return provider.submitTx(ark, ['checkpoint'])
  }

  const results = await Promise.allSettled([
    traceKeeperSubmit(operator, () => send('first'), first),
    traceKeeperSubmit(operator, () => send('second'), second),
  ])
  expect(results).toEqual([
    { status: 'rejected', reason: expect.any(ArkError) }, { status: 'rejected', reason: expect.any(ArkError) },
  ])
  expect(first.mock.calls).toEqual([[ray1]])
  expect(second.mock.calls).toEqual([[ray2]])
  expect(observed.map(item => item.hasSubscribers)).toEqual(before)
})

it.each([
  ['missing', undefined, 400, 1],
  ['duplicated', [ray1 + '-CDG', ray1 + '-CDG'], 400, 1],
  ['invalid', ray1 + '-CDG, ' + ray2 + '-LHR', 400, 1],
  ['unrelated status', ray1, 401, 1],
  ['two matching requests', ray1, 400, 2],
] as const)('leaves %s evidence unrecorded and preserves the same error', async (_label, header, status, count) => {
  const operator = await listen((_request, response) => {
    if (header) response.setHeader('CF-Ray', typeof header === 'string' ? header : [...header])
    response.writeHead(status).end(rejected)
  })
  const error = new ArkError(1, 'unsupported pubkey scheme', 'INVALID_ARK_PSBT')
  const capture = jest.fn()
  const send = async () => {
    for (let i = 0; i < count; i++) await (await fetch(operator + path, { method: 'POST' })).text()
    throw error
  }
  await expect(traceKeeperSubmit(operator, send, capture)).rejects.toBe(error)
  expect(capture).not.toHaveBeenCalled()
})

it('preserves success and never replaces an error with a tracing failure', async () => {
  const operator = await listen((_request, response) => response.writeHead(400, { 'CF-Ray': ray1 }).end(rejected))
  const value = { accepted: true }
  const error = new ArkError(1, 'unsupported pubkey scheme', 'INVALID_ARK_PSBT')
  const otherError = new Error('ordinary provider failure')
  const capture = jest.fn(() => { throw new Error('capture failed') })
  const read = async () => (await fetch(operator + path, { method: 'POST' })).text()
  await expect(traceKeeperSubmit(operator, async () => { await read(); return value }, capture)).resolves.toBe(value)
  await expect(traceKeeperSubmit(operator, async () => { await read(); throw otherError }, capture)).rejects.toBe(otherError)
  expect(capture).not.toHaveBeenCalled()
  await expect(traceKeeperSubmit(operator, async () => { await read(); throw error }, capture)).rejects.toBe(error)
  expect(capture.mock.calls).toEqual([[ray1]])
})
