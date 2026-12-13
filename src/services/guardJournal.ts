// Web Locks serialize cooperating tabs. Also check the exact journal after
// each await that precedes a send or write. A timeout, reload or storage
// change never authorizes replay against a different saved operation.
export function guardJournal(key: string, initial: string | null, message: string) {
  let expected = initial
  const assertCurrent = () => {
    if (localStorage.getItem(key) !== expected) throw new Error(message)
  }
  return {
    assertCurrent,
    save(value: object) {
      const raw = JSON.stringify(value)
      assertCurrent()
      localStorage.setItem(key, raw)
      expected = raw
    },
    remove() {
      assertCurrent()
      localStorage.removeItem(key)
      expected = null
    },
  }
}
