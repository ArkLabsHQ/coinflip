import type { Request, RequestHandler, Response } from 'express'

// An operator can disconnect while a wallet or vault write is still running.
export class AdminWork {
  private readonly pending = new Set<Promise<void>>()

  handle(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
    return (req, res, next) => {
      const job = handler(req, res)
      this.pending.add(job)
      void job.finally(() => this.pending.delete(job)).catch(next)
    }
  }

  drain() { return Promise.allSettled(this.pending) }
}

// Only the process owner can end an unresponsive SDK call without starting a second writer.
export function createProcessShutdown(stop: () => Promise<void>, exit: (code: number) => void = process.exit) {
  let stopping = false
  return async () => {
    if (stopping) return
    stopping = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let code = 0
    try {
      await Promise.race([stop(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Shutdown deadline reached. Reconcile pending work on restart.')), 8000)
      })])
    } catch (error) {
      console.error('Arcade shutdown failed', error)
      code = 1
    } finally { clearTimeout(timer) }
    exit(code)
  }
}
