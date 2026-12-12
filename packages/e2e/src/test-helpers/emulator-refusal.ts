export async function expectEmulatorScriptRefusal(response: Response): Promise<void> {
  const body = await response.json() as { code: number; message: string }
  if (response.status === 500) {
    expect(body).toMatchObject({ code: 13, message: 'internal error' })
    return
  }
  expect(response.status).toBe(400)
  expect([3, 9]).toContain(body.code)
  expect(body.message).toMatch(/^emulate offchain tx.*(?:script|opcode)/i)
}
