import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { DEFAULT_MAX_INPUT_BYTES, DEFAULT_REMBG_MODEL } from '../config'
import { readStreamCapped, readStreamWithLimit } from '../stream'

const SAFE_REMBG_MODEL_REGEX = /^[a-z0-9][\w-]*$/i
const MAX_STDERR_BYTES = 64 * 1024
export const DEFAULT_REMBG_MAX_QUEUE_SIZE = 16

/**
 * Error thrown when a concurrency limiter's wait queue is full.
 */
export class QueueFullError extends Error {
  readonly statusCode = 503

  constructor(message = 'Image processing queue is full; please retry later') {
    super(message)
    this.name = 'QueueFullError'
  }
}

export type ConcurrencyLimiter = <T>(fn: () => Promise<T>) => Promise<T>

export interface RemoveBackgroundOptions {
  allowedModels?: string[]
  timeoutMs?: number
  concurrency?: number
  maxQueueSize?: number
  limiter?: ConcurrencyLimiter
  endpoint?: string
  signal?: AbortSignal
  maxOutputBytes?: number
}

interface EndpointCallOptions {
  endpoint: string
  timeoutMs?: number
  signal?: AbortSignal
  maxOutputBytes: number
}

function formatExitError(code: number | null, signal: NodeJS.Signals | null, stderrBuffer: Buffer): Error {
  const stderr = stderrBuffer.toString().trim()
  const status = code !== null
    ? `code ${code}`
    : `signal ${signal ?? 'unknown'}`
  if (stderr) {
    return new Error(`rembg exited with ${status}`, {
      cause: { stderr },
    })
  }
  return new Error(`rembg exited with ${status}`)
}

export function validateRembgModel(model: string, allowedModels?: string[]): void {
  if (!SAFE_REMBG_MODEL_REGEX.test(model)) {
    throw new Error(`Invalid rembg model "${model}"`)
  }
  if (allowedModels !== undefined && !allowedModels.includes(model)) {
    throw new Error(`rembg model "${model}" is not in allowedModels`)
  }
}

export function createConcurrencyLimiter(limit?: number, maxQueueSize?: number): ConcurrencyLimiter {
  if (limit === undefined || limit <= 0 || !Number.isFinite(limit)) {
    return async fn => fn()
  }

  let activeCount = 0
  const waitQueue: Array<() => void> = []

  return async function withLimit<T>(fn: () => Promise<T>): Promise<T> {
    if (activeCount >= limit) {
      if (maxQueueSize !== undefined && Number.isFinite(maxQueueSize) && maxQueueSize >= 0 && waitQueue.length >= maxQueueSize) {
        throw new QueueFullError()
      }
      await new Promise<void>(resolve => waitQueue.push(resolve))
    }
    else {
      activeCount++
    }
    try {
      return await fn()
    }
    finally {
      const next = waitQueue.shift()
      if (next) {
        next()
      }
      else {
        activeCount--
      }
    }
  }
}

const defaultLimiters = new Map<string, ConcurrencyLimiter>()

function getDefaultLimiter(limit: number | undefined, maxQueueSize: number = DEFAULT_REMBG_MAX_QUEUE_SIZE): ConcurrencyLimiter {
  if (limit === undefined || limit <= 0 || !Number.isFinite(limit)) {
    return async fn => fn()
  }
  const key = `${limit}:${maxQueueSize}`
  let limiter = defaultLimiters.get(key)
  if (!limiter) {
    limiter = createConcurrencyLimiter(limit, maxQueueSize)
    defaultLimiters.set(key, limiter)
  }
  return limiter
}

async function removeBackgroundViaEndpoint(
  input: Buffer,
  model: string,
  options: EndpointCallOptions,
): Promise<Buffer> {
  const { endpoint, timeoutMs, signal } = options
  const form = new FormData()
  form.append('file', new Blob([
    new Uint8Array(input),
  ]), 'image')
  form.append('model', model)

  const signals: AbortSignal[] = []
  if (signal) {
    signals.push(signal)
  }
  if (timeoutMs !== undefined && timeoutMs > 0) {
    signals.push(AbortSignal.timeout(timeoutMs))
  }
  const combinedSignal = signals.length > 0
    ? AbortSignal.any(signals)
    : undefined

  const response = await fetch(endpoint, {
    method: 'POST',
    body: form,
    signal: combinedSignal,
  })

  if (!response.ok) {
    throw new Error(`rembg endpoint responded with ${response.status} ${response.statusText}`)
  }

  const contentLength = response.headers?.get('content-length') ?? null
  if (contentLength !== null) {
    const parsedLength = Number(contentLength)
    if (Number.isFinite(parsedLength) && parsedLength > options.maxOutputBytes) {
      await response.body?.cancel()
      throw new Error(`rembg endpoint response exceeded maximum allowed size of ${options.maxOutputBytes} bytes`)
    }
  }

  if (response.body) {
    return readStreamWithLimit(
      Readable.fromWeb(response.body),
      options.maxOutputBytes,
    )
  }

  const buf = Buffer.from(await response.arrayBuffer())
  if (buf.length > options.maxOutputBytes) {
    throw new Error(`rembg endpoint response exceeded maximum allowed size of ${options.maxOutputBytes} bytes`)
  }
  return buf
}

const SIGKILL_GRACE_MS = 5000

function killChildWithFallback(child: ChildProcessWithoutNullStreams): void {
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const clearKillTimer = () => {
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
    child.removeListener('close', clearKillTimer)
    child.removeListener('exit', clearKillTimer)
  }

  child.once('close', clearKillTimer)
  child.once('exit', clearKillTimer)
  child.kill()

  killTimer = setTimeout(() => {
    killTimer = undefined
    child.removeListener('close', clearKillTimer)
    child.removeListener('exit', clearKillTimer)
    child.kill('SIGKILL')
  }, SIGKILL_GRACE_MS)
  killTimer.unref?.()
}

function destroyChildStreams(child: ChildProcessWithoutNullStreams): void {
  child.stdin.destroy()
  child.stdout.destroy()
  child.stderr.destroy()
}

function setupAbortAndTimeout(
  child: ChildProcessWithoutNullStreams,
  fail: (err: Error) => void,
  timeoutMs?: number,
  signal?: AbortSignal,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => {
    killChildWithFallback(child)
    fail(signal?.reason instanceof Error
      ? signal.reason
      : new Error('rembg aborted'))
  }

  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true })
  }

  if (timeoutMs !== undefined && timeoutMs > 0) {
    timer = setTimeout(() => {
      killChildWithFallback(child)
      fail(new Error(`rembg timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  }

  return () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (signal) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

async function removeBackgroundViaSpawn(
  input: Buffer,
  model: string,
  maxOutputBytes: number,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('rembg aborted')
  }

  const child = spawn('rembg', ['i', '-m', model])

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false
    let cleanup = () => {}

    const fail = (err: Error) => {
      if (!settled) {
        settled = true
        cleanup()
        destroyChildStreams(child)
        reject(err)
      }
    }

    cleanup = setupAbortAndTimeout(child, fail, timeoutMs, signal)

    const stdoutPromise = readStreamWithLimit(child.stdout, maxOutputBytes)
    stdoutPromise.catch((err: unknown) => {
      killChildWithFallback(child)
      fail(err instanceof Error
        ? err
        : new Error(String(err)))
    })
    const stderrPromise = readStreamCapped(child.stderr, MAX_STDERR_BYTES).catch(() => Buffer.alloc(0))

    child.on('error', fail)
    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') {
        fail(err)
      }
    })

    child.on('close', (code, sig) => {
      if (settled) {
        return
      }
      if (code !== 0) {
        void stderrPromise.then(buf => fail(formatExitError(code, sig, buf)))
        return
      }
      void stdoutPromise.then(
        (output) => {
          if (!settled) {
            settled = true
            cleanup()
            resolve(output)
          }
        },
        (err: unknown) => fail(err instanceof Error
          ? err
          : new Error(String(err))),
      )
    })

    child.stdin.end(input)
  })
}

export async function removeBackground(
  input: Buffer,
  model = DEFAULT_REMBG_MODEL,
  options?: RemoveBackgroundOptions,
): Promise<Buffer> {
  validateRembgModel(model, options?.allowedModels)
  const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_MAX_INPUT_BYTES

  const runWithLimit = options?.limiter ?? getDefaultLimiter(options?.concurrency, options?.maxQueueSize)

  return runWithLimit(async () => {
    if (options?.endpoint !== undefined && options.endpoint !== '') {
      return removeBackgroundViaEndpoint(input, model, {
        endpoint: options.endpoint,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        maxOutputBytes,
      })
    }
    return removeBackgroundViaSpawn(input, model, maxOutputBytes, options?.timeoutMs, options?.signal)
  })
}
