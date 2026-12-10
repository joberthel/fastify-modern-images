import type { CoalescedPipelineResult } from '../src/pipeline'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveOptions } from '../src/config'
import * as negotiation from '../src/negotiation'
import { computeDerivedEtag } from '../src/negotiation'
import { InputLimitExceededError, isFatalInputLimitError, processedReplies, processPayload } from '../src/pipeline'
import { createConcurrencyLimiter, QueueFullError } from '../src/providers/rembg'
import { normalizeTransformParams, parseQuality } from '../src/validation'

const { sharpMock, removeBackgroundMock, readStreamWithLimitMock } = vi.hoisted(() => ({
  sharpMock: vi.fn(),
  removeBackgroundMock: vi.fn(),
  readStreamWithLimitMock: vi.fn(),
}))

vi.mock('sharp', () => ({
  default: sharpMock,
}))

vi.mock('../src/providers/rembg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/providers/rembg')>()
  return {
    ...actual,
    removeBackground: removeBackgroundMock,
  }
})

vi.mock('../src/stream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/stream')>()
  return {
    ...actual,
    readStreamWithLimit: readStreamWithLimitMock,
  }
})

describe('pipeline - isFatalInputLimitError', () => {
  it('returns true for InputLimitExceededError instances', () => {
    const err = new InputLimitExceededError('too many pixels')
    expect(err.name).toBe('InputLimitExceededError')
    expect(isFatalInputLimitError(err)).toBe(true)
  })

  it('returns true for Sharp pixel limit error messages', () => {
    expect(isFatalInputLimitError(new Error('Input image exceeds pixel limit'))).toBe(true)
    expect(isFatalInputLimitError(new Error('input image exceeds PIXEL LIMIT'))).toBe(true)
  })

  it('returns true for generic limit exceeded error messages', () => {
    expect(isFatalInputLimitError(new Error('Payload exceeds size limit'))).toBe(true)
  })

  it('returns false for unrelated errors and non-Error values', () => {
    expect(isFatalInputLimitError(new Error('corrupt jpeg'))).toBe(false)
    expect(isFatalInputLimitError(new Error('stream aborted'))).toBe(false)
    expect(isFatalInputLimitError('pixel limit')).toBe(false)
    expect(isFatalInputLimitError(null)).toBe(false)
    expect(isFatalInputLimitError(undefined)).toBe(false)
  })

  it('matches real sharp limitInputPixels error (contract test)', async () => {
    const { default: realSharp } = await vi.importActual<{ default: typeof import('sharp') }>('sharp')
    const pngBuffer = await realSharp({
      create: {
        width: 2,
        height: 2,
        channels: 3,
        background: { r: 255, g: 0, b: 0 },
      },
    }).png().toBuffer()

    let caughtError: unknown
    try {
      await realSharp(pngBuffer, { limitInputPixels: 1 }).metadata()
    }
    catch (err) {
      caughtError = err
    }

    expect(caughtError).toBeInstanceOf(Error)
    expect(isFatalInputLimitError(caughtError)).toBe(true)
  })
})

describe('pipeline - 304 Not Modified short-circuit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function createMockReply(upstreamEtag?: string) {
    const headers = new Map<string, unknown>()
    if (upstreamEtag !== undefined) {
      headers.set('etag', upstreamEtag)
    }
    headers.set('content-length', '1234')
    headers.set('accept-ranges', 'bytes')

    return {
      raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
      code: vi.fn().mockReturnThis(),
      header: vi.fn((key: string, val: unknown) => {
        headers.set(key.toLowerCase(), val)
      }),
      getHeader: vi.fn((key: string) => headers.get(key.toLowerCase())),
      removeHeader: vi.fn((key: string) => {
        headers.delete(key.toLowerCase())
      }),
      headers,
    }
  }

  it('short-circuits 304 before stream buffering, rembg, and sharp, and destroys the stream', async () => {
    const options = resolveOptions({
      rembg: { enabled: true },
    })
    const upstreamEtag = '"abc123"'
    const params = normalizeTransformParams({}, options.maxDimension, options.allowedDimensions)
    const quality = parseQuality(undefined, options.compression.avif.quality, options.quality)
    const expectedEtag = computeDerivedEtag(upstreamEtag, 'avif', quality, params, options.rembg.model)

    const stream = new PassThrough()
    const destroySpy = vi.spyOn(stream, 'destroy')
    const reply = createMockReply(upstreamEtag)
    const request = {
      headers: {
        'accept': 'image/avif,image/webp,*/*',
        'if-none-match': expectedEtag,
      },
      query: { ai: '' },
      log: {
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const result = await processPayload(request as never, reply as never, stream, options)

    expect(result).toBe('')
    expect(reply.code).toHaveBeenCalledWith(304)
    expect(reply.header).toHaveBeenCalledWith('ETag', expectedEtag)
    expect(reply.header).toHaveBeenCalledWith('Vary', 'Accept')
    expect(reply.removeHeader).toHaveBeenCalledWith('Content-Length')
    expect(reply.removeHeader).toHaveBeenCalledWith('accept-ranges')
    expect(processedReplies.has(reply as never)).toBe(true)
    expect(destroySpy).toHaveBeenCalledTimes(1)
    expect(readStreamWithLimitMock).not.toHaveBeenCalled()
    expect(removeBackgroundMock).not.toHaveBeenCalled()
    expect(sharpMock).not.toHaveBeenCalled()
  })

  it('does not short-circuit 304 when aiModel is invalid', async () => {
    const options = resolveOptions({
      rembg: {
        enabled: true,
        allowedModels: ['u2net'],
      },
      compression: {
        avif: { enabled: true },
        webp: { enabled: false },
        jpeg: { enabled: false },
        png: { enabled: false },
      },
    })
    const upstreamEtag = '"abc123"'
    const params = normalizeTransformParams({}, options.maxDimension, options.allowedDimensions)
    const candidateEtag = computeDerivedEtag(upstreamEtag, 'avif', options.compression.avif.quality, params, 'invalid-model')

    const inputBuffer = Buffer.from('raw-image')
    readStreamWithLimitMock.mockResolvedValueOnce(inputBuffer)
    removeBackgroundMock.mockRejectedValueOnce(new Error('Invalid rembg model'))

    const stream = new PassThrough()
    const reply = createMockReply(upstreamEtag)
    const request = {
      headers: {
        'accept': 'image/avif,image/webp,*/*',
        'if-none-match': candidateEtag,
      },
      query: { ai: 'invalid-model' },
      log: {
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const result = await processPayload(request as never, reply as never, stream, options)

    expect(readStreamWithLimitMock).toHaveBeenCalledTimes(1)
    expect(removeBackgroundMock).toHaveBeenCalledTimes(1)
    expect(reply.code).not.toHaveBeenCalledWith(304)
    expect(result).toBe(inputBuffer)
  })

  it('returns original inputBuffer when getBestFormat returns undefined after removeBackground', async () => {
    const options = resolveOptions({
      rembg: {
        enabled: true,
        allowedModels: ['u2net'],
      },
    })

    const inputBuffer = Buffer.from('raw-jpeg-bytes')
    const rembgPngBuffer = Buffer.from('rembg-png-bytes')
    readStreamWithLimitMock.mockResolvedValueOnce(inputBuffer)
    removeBackgroundMock.mockResolvedValueOnce(rembgPngBuffer)
    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({ width: 100, height: 100, format: 'png' }),
    })
    vi.spyOn(negotiation, 'getBestFormat').mockReturnValueOnce(undefined)

    const stream = new PassThrough()
    const reply = createMockReply('"etag-1"')
    const request = {
      headers: {
        accept: 'image/avif,image/webp,*/*',
      },
      query: { ai: 'u2net' },
      log: {
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const result = await processPayload(request as never, reply as never, stream, options)

    expect(removeBackgroundMock).toHaveBeenCalledTimes(1)
    expect(request.log.warn).toHaveBeenCalledTimes(1)
    expect(result).toBe(inputBuffer)
  })

  it('proceeds with transform when If-None-Match does not match any candidate derived ETag', async () => {
    const options = resolveOptions({})
    const inputBuffer = Buffer.from('raw-image')
    const encodedBuffer = Buffer.from('encoded-avif')
    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({ width: 100, height: 100, format: 'jpeg' }),
      autoOrient: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockResolvedValue(encodedBuffer),
      }),
    })

    const reply = createMockReply('"abc123"')
    const request = {
      headers: {
        'accept': 'image/avif',
        'if-none-match': '"stale-etag"',
      },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const result = await processPayload(request as never, reply as never, inputBuffer, options)
    expect(result).toBe(encodedBuffer)
    expect(reply.code).not.toHaveBeenCalledWith(304)
  })

  it('logs empty quality when format quality map omits the requested tier', async () => {
    const options = resolveOptions({})
    options.compression.avif.quality = {}
    const inputBuffer = Buffer.from('raw-image-payload')
    const encodedBuffer = Buffer.from('encoded')
    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({ width: 100, height: 100, format: 'jpeg' }),
      autoOrient: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockResolvedValue(encodedBuffer),
      }),
    })

    const reply = createMockReply()
    const request = {
      headers: { accept: 'image/avif' },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
    const result = await processPayload(request as never, reply as never, inputBuffer, options)
    expect(result).toBe(encodedBuffer)
    expect(request.log.info).toHaveBeenCalledWith(
      {
        inputType: '',
        outputType: 'image/avif',
        quality: undefined,
        reductionPct: 59,
      },
      'image transformed',
    )
  })
})

describe('pipeline - request coalescing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function createMockReply(upstreamEtag?: string) {
    const headers = new Map<string, unknown>()
    if (upstreamEtag !== undefined) {
      headers.set('etag', upstreamEtag)
    }
    headers.set('content-type', 'image/jpeg')

    return {
      raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
      code: vi.fn().mockReturnThis(),
      header: vi.fn((key: string, val: unknown) => {
        headers.set(key.toLowerCase(), val)
      }),
      getHeader: vi.fn((key: string) => headers.get(key.toLowerCase())),
      removeHeader: vi.fn((key: string) => {
        headers.delete(key.toLowerCase())
      }),
      headers,
    }
  }

  function createDeferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => {
      resolve = res
    })
    return { promise, resolve }
  }

  it('coalesces equivalent queries (/test.jpg?w=100 and /test.jpg?width=100) into a single transform/encode call', async () => {
    const options = resolveOptions({})
    const inFlight = new Map<string, Promise<CoalescedPipelineResult>>()
    const inputBuffer = Buffer.from('same-image-bytes')
    const encodedBuffer = Buffer.from('encoded-avif')

    const toBufferDeferred = createDeferred<Buffer>()
    const toFormatMock = vi.fn().mockReturnValue({
      toBuffer: vi.fn().mockReturnValue(toBufferDeferred.promise),
    })
    sharpMock.mockReturnValue({
      metadata: vi.fn().mockResolvedValue({ width: 200, height: 200, format: 'jpeg' }),
      autoOrient: vi.fn().mockReturnThis(),
      rotate: vi.fn().mockReturnThis(),
      resize: vi.fn().mockReturnThis(),
      toFormat: toFormatMock,
    })

    const req1 = {
      raw: { url: '/test.jpg?w=100' },
      headers: { accept: 'image/avif,image/webp,*/*' },
      query: { w: '100' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
    const req2 = {
      raw: { url: '/test.jpg?width=100' },
      headers: { accept: 'image/avif,image/webp,*/*' },
      query: { width: '100' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const p1 = processPayload(req1 as never, createMockReply() as never, inputBuffer, { options, inFlight })
    const p2 = processPayload(req2 as never, createMockReply() as never, inputBuffer, { options, inFlight })

    await vi.waitFor(() => {
      expect(toFormatMock).toHaveBeenCalledTimes(1)
    })

    toBufferDeferred.resolve(encodedBuffer)
    const [res1, res2] = await Promise.all([p1, p2])

    expect(sharpMock).toHaveBeenCalledTimes(1)
    expect(toFormatMock).toHaveBeenCalledTimes(1)
    expect(res1).toBe(encodedBuffer)
    expect(res2).toBe(encodedBuffer)
    expect(inFlight.size).toBe(0)
  })

  it('coalesces requests differing only in unused fit/position when no resize occurs', async () => {
    const options = resolveOptions({})
    const inFlight = new Map<string, Promise<CoalescedPipelineResult>>()
    const inputBuffer = Buffer.from('same-image-bytes')
    const encodedBuffer = Buffer.from('encoded-avif')

    const toBufferDeferred = createDeferred<Buffer>()
    const toFormatMock = vi.fn().mockReturnValue({
      toBuffer: vi.fn().mockReturnValue(toBufferDeferred.promise),
    })
    sharpMock.mockReturnValue({
      metadata: vi.fn().mockResolvedValue({ width: 200, height: 200, format: 'jpeg' }),
      autoOrient: vi.fn().mockReturnThis(),
      toFormat: toFormatMock,
    })

    const req1 = {
      raw: { url: '/test.jpg' },
      headers: { accept: 'image/avif' },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
    const req2 = {
      raw: { url: '/test.jpg?fit=contain&position=top' },
      headers: { accept: 'image/avif' },
      query: { fit: 'contain', position: 'top' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const p1 = processPayload(req1 as never, createMockReply() as never, inputBuffer, { options, inFlight })
    const p2 = processPayload(req2 as never, createMockReply() as never, inputBuffer, { options, inFlight })

    await vi.waitFor(() => {
      expect(toFormatMock).toHaveBeenCalledTimes(1)
    })

    toBufferDeferred.resolve(encodedBuffer)
    const [res1, res2] = await Promise.all([p1, p2])

    expect(sharpMock).toHaveBeenCalledTimes(1)
    expect(res1).toBe(encodedBuffer)
    expect(res2).toBe(encodedBuffer)
    expect(inFlight.size).toBe(0)
  })

  it('does not collide in inFlight when same URL has different inputBuffers or different upstream ETags', async () => {
    const options = resolveOptions({})
    const inFlight = new Map<string, Promise<CoalescedPipelineResult>>()

    const bufferA = Buffer.from('user-a-avatar')
    const bufferB = Buffer.from('user-b-avatar')
    const encodedA = Buffer.from('encoded-a')
    const encodedB = Buffer.from('encoded-b')

    const deferredA = createDeferred<Buffer>()
    const deferredB = createDeferred<Buffer>()

    let callCount = 0
    sharpMock.mockImplementation(() => {
      callCount++
      const targetPromise = callCount === 1
        ? deferredA.promise
        : deferredB.promise
      return {
        metadata: vi.fn().mockResolvedValue({ width: 100, height: 100, format: 'jpeg' }),
        autoOrient: vi.fn().mockReturnThis(),
        rotate: vi.fn().mockReturnThis(),
        resize: vi.fn().mockReturnThis(),
        toFormat: vi.fn().mockReturnValue({
          toBuffer: vi.fn().mockReturnValue(targetPromise),
        }),
      }
    })

    const reqA = {
      raw: { url: '/user/avatar?w=100' },
      headers: { accept: 'image/avif' },
      query: { w: '100' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
    const reqB = {
      raw: { url: '/user/avatar?w=100' },
      headers: { accept: 'image/avif' },
      query: { w: '100' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const pA = processPayload(reqA as never, createMockReply() as never, bufferA, { options, inFlight })
    const pB = processPayload(reqB as never, createMockReply() as never, bufferB, { options, inFlight })

    await vi.waitFor(() => {
      expect(sharpMock).toHaveBeenCalledTimes(2)
    })

    deferredA.resolve(encodedA)
    deferredB.resolve(encodedB)

    const [resA, resB] = await Promise.all([pA, pB])
    expect(resA).toBe(encodedA)
    expect(resB).toBe(encodedB)
    expect(inFlight.size).toBe(0)
  })

  it('skips Buffer.equals when no matching request is in flight and coalesces matching concurrent buffers without ETag', async () => {
    const options = resolveOptions({})
    const inFlight = new Map<string, Promise<CoalescedPipelineResult>>()

    const bufferA1 = Buffer.from('alpha-image-1')
    const bufferB1 = Buffer.from('bravo-image-2')
    const bufferB2 = Buffer.from('bravo-image-2')
    const encodedA = Buffer.from('encoded-a')
    const encodedB = Buffer.from('encoded-b')

    const equalsSpy = vi.spyOn(Buffer.prototype, 'equals')

    const deferredSingle = createDeferred<Buffer>()
    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({ width: 100, height: 100, format: 'jpeg' }),
      autoOrient: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockReturnValue(deferredSingle.promise),
      }),
    })
    const singleReq = {
      raw: { url: '/single.jpg' },
      headers: { accept: 'image/avif' },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
    const singlePromise = processPayload(singleReq as never, createMockReply() as never, bufferA1, { options, inFlight })
    await vi.waitFor(() => expect(sharpMock).toHaveBeenCalledTimes(1))
    expect(equalsSpy).not.toHaveBeenCalled()
    deferredSingle.resolve(encodedA)
    await singlePromise

    sharpMock.mockClear()
    const deferredA = createDeferred<Buffer>()
    const deferredB = createDeferred<Buffer>()
    let callCount = 0
    sharpMock.mockImplementation(() => {
      callCount++
      const targetPromise = callCount === 1
        ? deferredA.promise
        : deferredB.promise
      return {
        metadata: vi.fn().mockResolvedValue({ width: 100, height: 100, format: 'jpeg' }),
        autoOrient: vi.fn().mockReturnThis(),
        resize: vi.fn().mockReturnThis(),
        toFormat: vi.fn().mockReturnValue({
          toBuffer: vi.fn().mockReturnValue(targetPromise),
        }),
      }
    })

    const makeReq = () => ({
      raw: { url: '/avatar.jpg?w=64' },
      headers: { accept: 'image/avif' },
      query: { w: '64' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    })

    const pA = processPayload(makeReq() as never, createMockReply() as never, bufferA1, { options, inFlight })
    const pB1 = processPayload(makeReq() as never, createMockReply() as never, bufferB1, { options, inFlight })
    const pB2 = processPayload(makeReq() as never, createMockReply() as never, bufferB2, { options, inFlight })

    await vi.waitFor(() => {
      expect(sharpMock).toHaveBeenCalledTimes(2)
    })
    expect(equalsSpy).toHaveBeenCalled()

    deferredA.resolve(encodedA)
    deferredB.resolve(encodedB)
    const [resA, resB1, resB2] = await Promise.all([pA, pB1, pB2])
    expect(resA).toBe(encodedA)
    expect(resB1).toBe(encodedB)
    expect(resB2).toBe(encodedB)
    expect(inFlight.size).toBe(0)
    equalsSpy.mockRestore()
  })

  it('coalesces removeBackground for concurrent identical requests with ?ai=...', async () => {
    const options = resolveOptions({
      rembg: { enabled: true },
    })
    const inFlight = new Map<string, Promise<CoalescedPipelineResult>>()
    const inputBuffer = Buffer.from('raw-photo')
    const rembgBuffer = Buffer.from('rembg-png')
    const encodedBuffer = Buffer.from('encoded-avif')

    const rembgDeferred = createDeferred<Buffer>()
    removeBackgroundMock.mockReturnValue(rembgDeferred.promise)

    sharpMock.mockReturnValue({
      metadata: vi.fn().mockResolvedValue({ width: 100, height: 100, format: 'png' }),
      autoOrient: vi.fn().mockReturnThis(),
      rotate: vi.fn().mockReturnThis(),
      resize: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockResolvedValue(encodedBuffer),
      }),
    })

    const req1 = {
      raw: { url: '/photo.png?ai=u2net' },
      headers: { accept: 'image/avif' },
      query: { ai: 'u2net' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
    const req2 = {
      raw: { url: '/photo.png?a=u2net' },
      headers: { accept: 'image/avif' },
      query: { a: 'u2net' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const p1 = processPayload(req1 as never, createMockReply('"etag-1"') as never, inputBuffer, { options, inFlight })
    const p2 = processPayload(req2 as never, createMockReply('"etag-1"') as never, inputBuffer, { options, inFlight })

    await vi.waitFor(() => {
      expect(removeBackgroundMock).toHaveBeenCalledTimes(1)
    })

    rembgDeferred.resolve(rembgBuffer)
    const [res1, res2] = await Promise.all([p1, p2])

    expect(removeBackgroundMock).toHaveBeenCalledTimes(1)
    expect(sharpMock).toHaveBeenCalledTimes(1)
    expect(res1).toBe(encodedBuffer)
    expect(res2).toBe(encodedBuffer)
    expect(inFlight.size).toBe(0)
  })

  it('aborts removeBackground signal when reply.raw emits close before completion and cleans up listener', async () => {
    const options = resolveOptions({
      rembg: { enabled: true },
    })
    const inputBuffer = Buffer.from('raw-photo')
    let rejectRembg!: (err: unknown) => void
    const rembgPromise = new Promise<Buffer>((_resolve, reject) => {
      rejectRembg = reject
    })
    let capturedSignal: AbortSignal | undefined

    removeBackgroundMock.mockImplementationOnce(async (_buf: Buffer, _model: string, opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal
      return rembgPromise
    })

    const rawReply = Object.assign(new EventEmitter(), {
      writableFinished: false,
      destroyed: false,
    })

    const req = {
      raw: { url: '/photo.png?ai=u2net' },
      headers: { accept: 'image/avif' },
      query: { ai: 'u2net' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const reply = {
      ...createMockReply('"etag-1"'),
      raw: rawReply,
    }

    const pending = processPayload(req as never, reply as never, inputBuffer, options)

    await vi.waitFor(() => {
      expect(removeBackgroundMock).toHaveBeenCalledTimes(1)
    })

    expect(capturedSignal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(false)
    expect(rawReply.listenerCount('close')).toBe(1)

    rawReply.destroyed = true
    rawReply.emit('close')

    expect(capturedSignal?.aborted).toBe(true)

    rejectRembg(new DOMException('The operation was aborted.', 'AbortError'))
    const result = await pending
    expect(result).toBe(inputBuffer)
    expect(rawReply.listenerCount('close')).toBe(0)
  })

  it('aborts immediately when reply.raw is already destroyed and ignores close when writableFinished is true', async () => {
    const options = resolveOptions({
      rembg: { enabled: true },
    })
    const inputBuffer = Buffer.from('raw-photo')
    let capturedSignal: AbortSignal | undefined

    removeBackgroundMock.mockImplementationOnce(async (_buf: Buffer, _model: string, opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal
      throw new DOMException('Aborted', 'AbortError')
    })

    const destroyedReply = {
      ...createMockReply('"etag-1"'),
      raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: true }),
    }
    const req = {
      raw: { url: '/photo.png?ai=isnet-general-use' },
      headers: { accept: 'image/avif' },
      query: { ai: '' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
    const res1 = await processPayload(req as never, destroyedReply as never, inputBuffer, options)
    expect(capturedSignal?.aborted).toBe(true)
    expect(res1).toBe(inputBuffer)

    // Normal close after reply.raw.writableFinished === true does not abort signal
    let finishedSignal: AbortSignal | undefined
    let rejectPending!: (err: unknown) => void
    removeBackgroundMock.mockImplementationOnce(async (_buf: Buffer, _model: string, opts?: { signal?: AbortSignal }) => {
      finishedSignal = opts?.signal
      return new Promise<Buffer>((_resolve, reject) => {
        rejectPending = reject
      })
    })
    const finishedRawReply = Object.assign(new EventEmitter(), {
      writableFinished: true,
      destroyed: false,
    })
    const finishedReply = {
      ...createMockReply('"etag-1"'),
      raw: finishedRawReply,
    }
    const pendingFinished = processPayload(req as never, finishedReply as never, inputBuffer, options)
    await vi.waitFor(() => expect(finishedSignal).toBeDefined())
    finishedRawReply.emit('close')
    expect(finishedSignal?.aborted).toBe(false)
    rejectPending(new Error('done'))
    await pendingFinished
  })
})

describe('pipeline - animated / multi-page image bypass', () => {
  it('bypasses transformation and returns original inputBuffer when metadata.pages > 1', async () => {
    const toFormatSpy = vi.fn()
    sharpMock.mockImplementation(() => ({
      metadata: vi.fn().mockResolvedValue({
        format: 'webp',
        width: 100,
        height: 100,
        pages: 3,
      }),
      trim: vi.fn().mockReturnThis(),
      toFormat: toFormatSpy,
    }))

    const options = resolveOptions({})
    const inputBuffer = Buffer.from('animated-webp-bytes')
    const req = {
      url: '/animated.webp',
      headers: { accept: 'image/avif,image/webp,*/*' },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
    const reply = {
      raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
      getHeader: vi.fn((key: string) => (key.toLowerCase() === 'content-type'
        ? 'image/webp'
        : undefined)),
      header: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      code: vi.fn().mockReturnThis(),
    }

    const result = await processPayload(req as never, reply as never, inputBuffer, options)

    expect(result).toBe(inputBuffer)
    expect(toFormatSpy).not.toHaveBeenCalled()
    expect(reply.header).toHaveBeenCalledTimes(1)
    expect(reply.header).toHaveBeenCalledWith('Vary', 'Accept')
    expect(reply.type).not.toHaveBeenCalled()
    expect(reply.code).not.toHaveBeenCalled()
    expect(req.log.warn).not.toHaveBeenCalled()
  })
})

describe('pipeline - coalesced request disconnect handling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function createDeferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  function createMockReply() {
    const headers = new Map<string, unknown>([
      ['content-type', 'image/png'],
    ])

    return {
      raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
      code: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      header: vi.fn((key: string, val: unknown) => {
        headers.set(key.toLowerCase(), val)
        return this
      }),
      getHeader: vi.fn((key: string) => headers.get(key.toLowerCase())),
      removeHeader: vi.fn((key: string) => {
        headers.delete(key.toLowerCase())
      }),
    }
  }

  it('does not abort shared in-flight removeBackground when leader disconnects while follower is waiting', async () => {
    const options = resolveOptions({
      rembg: { enabled: true },
    })
    const inFlight = new Map<string, Promise<CoalescedPipelineResult>>()
    const inputBuffer = Buffer.from('input-png')
    const rembgBuffer = Buffer.from('rembg-png')
    const encodedBuffer = Buffer.from('encoded-avif')

    const rembgDeferred = createDeferred<Buffer>()
    let capturedSignal: AbortSignal | undefined
    removeBackgroundMock.mockImplementation(async (_buf, _model, opts) => {
      capturedSignal = opts?.signal
      return rembgDeferred.promise
    })

    sharpMock.mockReturnValue({
      metadata: vi.fn().mockResolvedValue({ width: 100, height: 100, format: 'png' }),
      autoOrient: vi.fn().mockReturnThis(),
      rotate: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockResolvedValue(encodedBuffer),
      }),
    })

    const leaderReq = {
      raw: { url: '/photo.png?ai=1' },
      headers: { accept: 'image/avif,image/webp,*/*' },
      query: { ai: '1' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
    const followerReq = {
      raw: { url: '/photo.png?ai=1' },
      headers: { accept: 'image/avif,image/webp,*/*' },
      query: { ai: '1' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const leaderReply = createMockReply()
    const followerReply = createMockReply()
    const pLeader = processPayload(leaderReq as never, leaderReply as never, inputBuffer, { options, inFlight })
    const pFollower = processPayload(followerReq as never, followerReply as never, inputBuffer, { options, inFlight })

    await vi.waitFor(() => {
      expect(removeBackgroundMock).toHaveBeenCalledTimes(1)
    })

    // Leader disconnects while follower is still waiting
    leaderReply.raw.destroyed = true
    leaderReply.raw.emit('close')

    expect(capturedSignal?.aborted).toBe(false)

    rembgDeferred.resolve(rembgBuffer)
    const [, followerResult] = await Promise.all([pLeader, pFollower])

    expect(followerResult).toBe(encodedBuffer)
    expect(followerReq.log.error).not.toHaveBeenCalled()
    expect(inFlight.size).toBe(0)
  })

  it('aborts shared in-flight removeBackground when all coalesced waiters disconnect', async () => {
    const options = resolveOptions({
      rembg: { enabled: true },
    })
    const inFlight = new Map<string, Promise<CoalescedPipelineResult>>()
    const inputBuffer = Buffer.from('input-png')

    const rembgDeferred = createDeferred<Buffer>()
    let capturedSignal: AbortSignal | undefined
    removeBackgroundMock.mockImplementation(async (_buf, _model, opts) => {
      capturedSignal = opts?.signal
      return rembgDeferred.promise
    })

    const leaderReq = {
      raw: { url: '/photo.png?ai=1' },
      headers: { accept: 'image/avif,image/webp,*/*' },
      query: { ai: '1' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
    const followerReq = {
      raw: { url: '/photo.png?ai=1' },
      headers: { accept: 'image/avif,image/webp,*/*' },
      query: { ai: '1' },
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const leaderReply = createMockReply()
    const followerReply = createMockReply()
    const pLeader = processPayload(leaderReq as never, leaderReply as never, inputBuffer, { options, inFlight })
    const pFollower = processPayload(followerReq as never, followerReply as never, inputBuffer, { options, inFlight })

    await vi.waitFor(() => {
      expect(removeBackgroundMock).toHaveBeenCalledTimes(1)
    })

    leaderReply.raw.destroyed = true
    leaderReply.raw.emit('close')
    expect(capturedSignal?.aborted).toBe(false)

    followerReply.raw.destroyed = true
    followerReply.raw.emit('close')
    expect(capturedSignal?.aborted).toBe(true)

    const abortErr = new Error('The operation was aborted')
    abortErr.name = 'AbortError'
    rembgDeferred.reject(abortErr)

    const [leaderResult, followerResult] = await Promise.all([pLeader, pFollower])
    expect(leaderResult).toBe(inputBuffer)
    expect(followerResult).toBe(inputBuffer)
    expect(inFlight.size).toBe(0)
  })
})

describe('pipeline - Vary and Cache-Control on fallback paths', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function createFallbackReply(initialHeaders: Record<string, unknown> = {}) {
    const headers = new Map<string, unknown>([
      ['content-type', 'image/png'],
      ...Object.entries(initialHeaders).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ] as const),
    ])

    return {
      raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
      code: vi.fn().mockReturnThis(),
      header: vi.fn((key: string, val: unknown) => {
        headers.set(key.toLowerCase(), val)
      }),
      getHeader: vi.fn((key: string) => headers.get(key.toLowerCase())),
      removeHeader: vi.fn((key: string) => {
        headers.delete(key.toLowerCase())
      }),
      headers,
    }
  }

  it('sets Vary: Accept on early no-format fallback without duplicating existing Accept', async () => {
    const options = resolveOptions({
      compression: {
        jpeg: { enabled: false },
        png: { enabled: false },
      },
    })
    const payload = Buffer.from('raw-png')
    const reply = createFallbackReply({ Vary: 'Origin' })
    reply.headers.delete('content-type')
    const req = {
      headers: { accept: 'image/gif' },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const result = await processPayload(req as never, reply as never, payload, options)

    expect(result).toBe(payload)
    expect(reply.headers.get('vary')).toBe('Origin, Accept')
    expect(reply.headers.get('cache-control')).toBeUndefined()
    expect(sharpMock).not.toHaveBeenCalled()

    const replyWithAccept = createFallbackReply({ Vary: 'Origin, accept' })
    await processPayload(req as never, replyWithAccept as never, payload, options)
    expect(replyWithAccept.headers.get('vary')).toBe('Origin, accept')
  })

  it('sets Vary: Accept on post-metadata no-format fallback', async () => {
    const options = resolveOptions({
      compression: {
        avif: { enabled: false },
        webp: { enabled: false },
        jpeg: { enabled: true },
        png: { enabled: false },
      },
    })
    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({ format: 'png', hasAlpha: true }),
      trim: vi.fn().mockReturnThis(),
      toFormat: vi.fn(),
    })

    const payload = Buffer.from('alpha-png')
    const reply = createFallbackReply()
    const req = {
      headers: { accept: 'image/jpeg' },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const result = await processPayload(req as never, reply as never, payload, options)

    expect(result).toBe(payload)
    expect(reply.headers.get('vary')).toBe('Accept')
    expect(reply.headers.get('cache-control')).toBeUndefined()
    expect(req.log.warn).toHaveBeenCalledTimes(1)
  })

  it('sets Vary: Accept and Cache-Control: no-store on error fallback', async () => {
    const options = resolveOptions({})
    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockRejectedValue(new Error('corrupt image')),
      trim: vi.fn().mockReturnThis(),
      toFormat: vi.fn(),
    })

    const payload = Buffer.from('corrupt-png')
    const reply = createFallbackReply({ 'Cache-Control': 'public, max-age=31536000' })
    const req = {
      headers: { accept: 'image/webp' },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const result = await processPayload(req as never, reply as never, payload, options)

    expect(result).toBe(payload)
    expect(reply.headers.get('vary')).toBe('Accept')
    expect(reply.headers.get('cache-control')).toBe('no-store')
    expect(req.log.error).toHaveBeenCalledTimes(1)
  })
})

describe('pipeline - input limit handling and Content-Length short-circuit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function createReply(contentLength?: number | string) {
    const headers = new Map<string, unknown>()
    headers.set('content-type', 'image/jpeg')
    if (contentLength !== undefined) {
      headers.set('content-length', contentLength)
    }

    return {
      raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
      code: vi.fn().mockReturnThis(),
      header: vi.fn((key: string, val: unknown) => {
        headers.set(key.toLowerCase(), val)
      }),
      getHeader: vi.fn((key: string) => headers.get(key.toLowerCase())),
      removeHeader: vi.fn((key: string) => {
        headers.delete(key.toLowerCase())
      }),
    }
  }

  function createRequest() {
    return {
      headers: { accept: 'image/avif,image/webp,*/*' },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
  }

  it('destroys stream and throws InputLimitExceededError without buffering when Content-Length exceeds maxInputBytes in error mode', async () => {
    const options = resolveOptions({ maxInputBytes: 100, onLimitExceeded: 'error' })
    const stream = new PassThrough()
    const destroySpy = vi.spyOn(stream, 'destroy')
    const reply = createReply('101')
    const request = createRequest()

    await expect(
      processPayload(request as never, reply as never, stream, options),
    ).rejects.toBeInstanceOf(InputLimitExceededError)

    expect(destroySpy).toHaveBeenCalledTimes(1)
    expect(readStreamWithLimitMock).not.toHaveBeenCalled()
    expect(sharpMock).not.toHaveBeenCalled()
  })

  it('passes through stream without buffering or destroying when Content-Length exceeds maxInputBytes in passthrough mode', async () => {
    const options = resolveOptions({ maxInputBytes: 100, onLimitExceeded: 'passthrough' })
    const stream = new PassThrough()
    const destroySpy = vi.spyOn(stream, 'destroy')
    const reply = createReply(101)
    const request = createRequest()

    const result = await processPayload(request as never, reply as never, stream, options)

    expect(result).toBe(stream)
    expect(destroySpy).not.toHaveBeenCalled()
    expect(readStreamWithLimitMock).not.toHaveBeenCalled()
    expect(sharpMock).not.toHaveBeenCalled()
    expect(request.log.warn).toHaveBeenCalledTimes(1)
  })

  it('handles Buffer exceeding maxInputBytes according to onLimitExceeded', async () => {
    const buffer = Buffer.alloc(101)

    const errorOptions = resolveOptions({ maxInputBytes: 100, onLimitExceeded: 'error' })
    await expect(
      processPayload(createRequest() as never, createReply() as never, buffer, errorOptions),
    ).rejects.toBeInstanceOf(InputLimitExceededError)

    const passthroughOptions = resolveOptions({ maxInputBytes: 100, onLimitExceeded: 'passthrough' })
    const req = createRequest()
    const result = await processPayload(req as never, createReply() as never, buffer, passthroughOptions)
    expect(result).toBe(buffer)
    expect(req.log.warn).toHaveBeenCalledTimes(1)
  })

  it('passes through inputBuffer when sharp throws pixel limit error in passthrough mode', async () => {
    const options = resolveOptions({
      onLimitExceeded: 'passthrough',
      sharpInputOptions: { limitInputPixels: 1 },
    })
    const inputBuffer = Buffer.from('raw-image')
    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockRejectedValue(new Error('Input image exceeds pixel limit')),
    })

    const req = createRequest()
    const result = await processPayload(req as never, createReply() as never, inputBuffer, options)

    expect(result).toBe(inputBuffer)
    expect(req.log.warn).toHaveBeenCalledTimes(1)
    expect(req.log.error).not.toHaveBeenCalled()
  })

  it('ignores negative numeric Content-Length and falls back to stream buffering', async () => {
    const options = resolveOptions({ maxInputBytes: 100, onLimitExceeded: 'passthrough' })
    const stream = new PassThrough()
    const reply = createReply(-1)
    const request = createRequest()
    readStreamWithLimitMock.mockRejectedValueOnce(new InputLimitExceededError('Stream exceeded limit'))

    await expect(
      processPayload(request as never, reply as never, stream, options),
    ).rejects.toBeInstanceOf(InputLimitExceededError)
    expect(readStreamWithLimitMock).toHaveBeenCalledTimes(1)
  })

  it('ignores non-numeric and unsafe-integer string Content-Length headers', async () => {
    const options = resolveOptions({ maxInputBytes: 100, onLimitExceeded: 'error' })
    for (const badHeader of ['invalid', '99999999999999999999']) {
      const stream = new PassThrough()
      readStreamWithLimitMock.mockRejectedValueOnce(new InputLimitExceededError('Stream exceeded limit'))
      await expect(
        processPayload(createRequest() as never, createReply(badHeader) as never, stream, options),
      ).rejects.toBeInstanceOf(InputLimitExceededError)
    }
  })

  it('throws InputLimitExceededError when Buffer Content-Length exceeds maxInputBytes in error mode', async () => {
    const options = resolveOptions({ maxInputBytes: 100, onLimitExceeded: 'error' })
    const buffer = Buffer.from('small')
    await expect(
      processPayload(createRequest() as never, createReply('101') as never, buffer, options),
    ).rejects.toBeInstanceOf(InputLimitExceededError)
  })

  it('rethrows pixel limit error from sharp when onLimitExceeded is error', async () => {
    const options = resolveOptions({
      onLimitExceeded: 'error',
      sharpInputOptions: { limitInputPixels: 1 },
    })
    const inputBuffer = Buffer.from('raw-image')
    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockRejectedValue(new Error('Input image exceeds pixel limit')),
    })

    await expect(
      processPayload(createRequest() as never, createReply() as never, inputBuffer, options),
    ).rejects.toThrow('Input image exceeds pixel limit')
  })
})

describe('pipeline - size regression fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function createRegressionReply(contentType = 'image/jpeg') {
    const headers = new Map<string, unknown>([
      ['content-type', contentType],
      ['etag', '"upstream-1"'],
    ])

    return {
      raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
      code: vi.fn().mockReturnThis(),
      header: vi.fn((key: string, val: unknown) => {
        headers.set(key.toLowerCase(), val)
      }),
      getHeader: vi.fn((key: string) => headers.get(key.toLowerCase())),
      removeHeader: vi.fn((key: string) => {
        headers.delete(key.toLowerCase())
      }),
      headers,
    }
  }

  it('returns original buffer when output is larger than input, no transform is requested, and original format is accepted', async () => {
    const options = resolveOptions({})
    const inputBuffer = Buffer.from('small-jpeg')
    const largerEncoded = Buffer.from('much-larger-encoded-output')

    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({
        width: 100,
        height: 100,
        format: 'jpeg',
        hasAlpha: false,
      }),
      autoOrient: vi.fn().mockReturnThis(),
      rotate: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockResolvedValue(largerEncoded),
      }),
    })

    const reply = createRegressionReply('image/jpeg')
    const req = {
      headers: { accept: 'image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5' },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const result = await processPayload(req as never, reply as never, inputBuffer, options)

    expect(result).toBe(inputBuffer)
    expect(reply.headers.get('content-type')).toBe('image/jpeg')
    expect(reply.headers.get('etag')).toBe('"upstream-1"')
    expect(req.log.info).not.toHaveBeenCalled()
  })

  it('serves encoded output when size increases but a transformation, explicit quality, or EXIF orientation is present', async () => {
    const options = resolveOptions({})
    const inputBuffer = Buffer.from('small-jpeg')
    const largerEncoded = Buffer.from('much-larger-encoded-output')

    for (const testCase of [
      {
        query: { width: '50' },
        orientation: undefined,
      },
      {
        query: { q: '9' },
        orientation: undefined,
      },
      { query: {}, orientation: 6 },
    ]) {
      sharpMock.mockReturnValueOnce({
        metadata: vi.fn().mockResolvedValue({
          width: 100,
          height: 100,
          format: 'jpeg',
          hasAlpha: false,
          orientation: testCase.orientation,
        }),
        autoOrient: vi.fn().mockReturnThis(),
        rotate: vi.fn().mockReturnThis(),
        resize: vi.fn().mockReturnThis(),
        toFormat: vi.fn().mockReturnValue({
          toBuffer: vi.fn().mockResolvedValue(largerEncoded),
        }),
      })

      const reply = createRegressionReply('image/jpeg')
      const req = {
        headers: { accept: 'image/webp,image/jpeg' },
        query: testCase.query,
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        },
      }

      const result = await processPayload(req as never, reply as never, inputBuffer, options)

      expect(result).toBe(largerEncoded)
      expect(reply.headers.get('content-type')).toBe('image/webp')
    }
  })

  it('serves encoded output when size increases but client does not accept the original format', async () => {
    const options = resolveOptions({})
    const inputBuffer = Buffer.from('small-jpeg')
    const largerEncoded = Buffer.from('much-larger-encoded-output')

    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({
        width: 100,
        height: 100,
        format: 'jpeg',
        hasAlpha: false,
      }),
      autoOrient: vi.fn().mockReturnThis(),
      rotate: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockResolvedValue(largerEncoded),
      }),
    })

    const reply = createRegressionReply('image/jpeg')
    const req = {
      headers: { accept: 'image/webp' },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const result = await processPayload(req as never, reply as never, inputBuffer, options)

    expect(result).toBe(largerEncoded)
    expect(reply.headers.get('content-type')).toBe('image/webp')
  })

  it('falls back to original buffer when Accept header is empty and size increases', async () => {
    const options = resolveOptions({})
    const inputBuffer = Buffer.from('small-jpeg')
    const largerEncoded = Buffer.from('much-larger-encoded-output')

    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({
        width: 100,
        height: 100,
        format: 'jpeg',
        hasAlpha: false,
      }),
      autoOrient: vi.fn().mockReturnThis(),
      rotate: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockResolvedValue(largerEncoded),
      }),
    })

    const reply = createRegressionReply('image/jpeg')
    const req = {
      headers: {},
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const result = await processPayload(req as never, reply as never, inputBuffer, options)

    expect(result).toBe(inputBuffer)
    expect(reply.headers.get('content-type')).toBe('image/jpeg')
  })

  it('infers original content-type from metadata format (including heif->avif) or serves encoded when unknown', async () => {
    const options = resolveOptions({})
    const inputBuffer = Buffer.from('small-heif')
    const largerEncoded = Buffer.from('much-larger-encoded-output')

    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({
        width: 100,
        height: 100,
        format: 'heif',
        hasAlpha: false,
      }),
      autoOrient: vi.fn().mockReturnThis(),
      rotate: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockResolvedValue(largerEncoded),
      }),
    })

    const replyWithoutContentType = createRegressionReply('')
    const reqAcceptingAvif = {
      headers: { accept: 'image/avif,image/webp' },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }

    const heifResult = await processPayload(reqAcceptingAvif as never, replyWithoutContentType as never, inputBuffer, options)
    expect(heifResult).toBe(inputBuffer)

    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({
        width: 100,
        height: 100,
        format: undefined,
        hasAlpha: false,
      }),
      autoOrient: vi.fn().mockReturnThis(),
      rotate: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockResolvedValue(largerEncoded),
      }),
    })

    const replyUnknownFormat = createRegressionReply('')
    replyUnknownFormat.headers.delete('content-type')
    const unknownResult = await processPayload(reqAcceptingAvif as never, replyUnknownFormat as never, inputBuffer, options)
    expect(unknownResult).toBe(largerEncoded)
    expect(replyUnknownFormat.headers.get('content-type')).toBe('image/avif')

    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({
        width: 100,
        height: 100,
        format: 'jpeg',
        hasAlpha: false,
      }),
      autoOrient: vi.fn().mockReturnThis(),
      rotate: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockResolvedValue(largerEncoded),
      }),
    })

    const replyUndefinedContentType = createRegressionReply('')
    replyUndefinedContentType.headers.delete('content-type')
    const jpegFallbackResult = await processPayload(
      {
        headers: { accept: 'image/avif,image/jpeg' },
        query: {},
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        },
      } as never,
      replyUndefinedContentType as never,
      inputBuffer,
      options,
    )
    expect(jpegFallbackResult).toBe(inputBuffer)
  })
})

describe('pipeline - post-transform ETag 304 on HEAD', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns 304 empty stream when post-metadata derivedEtag matches If-None-Match on HEAD', async () => {
    const options = resolveOptions({
      rembg: { enabled: true },
      compression: {
        avif: { enabled: false },
        webp: { enabled: false },
        jpeg: { enabled: true, priority: 10 },
        png: { enabled: true, priority: 5 },
      },
    })
    const inputBuffer = Buffer.from('alpha-png')
    const encodedBuffer = Buffer.from('encoded-png')
    removeBackgroundMock.mockResolvedValue(inputBuffer)

    const mockSharpChain = () => ({
      metadata: vi.fn().mockResolvedValue({
        width: 10,
        height: 10,
        format: 'png',
        hasAlpha: true,
      }),
      autoOrient: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockResolvedValue(encodedBuffer),
      }),
    })

    sharpMock.mockReturnValueOnce(mockSharpChain())
    const headers1 = new Map<string, unknown>([
      ['content-type', 'image/png'],
      ['etag', '"upstream-1"'],
    ])
    const reply1 = {
      raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
      statusCode: 200,
      code: vi.fn().mockReturnThis(),
      header: vi.fn((k: string, v: unknown) => headers1.set(k.toLowerCase(), v)),
      getHeader: vi.fn((k: string) => headers1.get(k.toLowerCase())),
      removeHeader: vi.fn((k: string) => headers1.delete(k.toLowerCase())),
    }
    await processPayload(
      {
        headers: { accept: 'image/jpeg, image/png' },
        query: { ai: 'u2net' },
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        },
      } as never,
      reply1 as never,
      inputBuffer,
      options,
    )
    const derivedEtag = headers1.get('etag') as string
    expect(derivedEtag).toBeDefined()

    sharpMock.mockReturnValueOnce(mockSharpChain())
    const headers2 = new Map<string, unknown>([
      ['content-type', 'image/png'],
      ['etag', '"upstream-1"'],
    ])
    const reply2 = {
      raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
      statusCode: 200,
      code: vi.fn((status: number) => {
        reply2.statusCode = status
        return reply2
      }),
      header: vi.fn((k: string, v: unknown) => headers2.set(k.toLowerCase(), v)),
      getHeader: vi.fn((k: string) => headers2.get(k.toLowerCase())),
      removeHeader: vi.fn((k: string) => headers2.delete(k.toLowerCase())),
    }
    const result = await processPayload(
      {
        headers: {
          'accept': 'image/jpeg, image/png',
          'if-none-match': [derivedEtag],
        },
        query: { ai: 'u2net' },
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        },
      } as never,
      reply2 as never,
      inputBuffer,
      { options, isHead: true },
    )

    expect(reply2.code).toHaveBeenCalledWith(304)
    expect(result).toBeInstanceOf(Readable)
  })

  it('propagates QueueFullError with Cache-Control: no-store when sharpLimiter queue is full', async () => {
    const options = resolveOptions({})
    const sharpLimiter = createConcurrencyLimiter(1, 0)
    let releaseFirst!: () => void
    const firstGate = new Promise<Buffer>((resolve) => {
      releaseFirst = () => resolve(Buffer.from('encoded'))
    })

    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({ width: 100, height: 100, format: 'jpeg' }),
      autoOrient: vi.fn().mockReturnThis(),
      toFormat: vi.fn().mockReturnValue({
        toBuffer: vi.fn().mockReturnValue(firstGate),
      }),
    })

    const headers1 = new Map<string, unknown>([
      ['content-type', 'image/jpeg'],
    ])
    const reply1 = {
      raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
      header: vi.fn((k: string, v: unknown) => headers1.set(k.toLowerCase(), v)),
      getHeader: vi.fn((k: string) => headers1.get(k.toLowerCase())),
      removeHeader: vi.fn((k: string) => headers1.delete(k.toLowerCase())),
    }
    const headers2 = new Map<string, unknown>([
      ['content-type', 'image/jpeg'],
    ])
    const reply2 = {
      raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
      header: vi.fn((k: string, v: unknown) => headers2.set(k.toLowerCase(), v)),
      getHeader: vi.fn((k: string) => headers2.get(k.toLowerCase())),
      removeHeader: vi.fn((k: string) => headers2.delete(k.toLowerCase())),
    }

    const p1 = processPayload(
      {
        raw: { url: '/a.jpg' },
        headers: { accept: 'image/webp' },
        query: {},
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        },
      } as never,
      reply1 as never,
      Buffer.from('image-a'),
      { options, sharpLimiter },
    )

    await vi.waitFor(() => {
      expect(sharpMock).toHaveBeenCalledTimes(1)
    })

    const req2 = {
      raw: { url: '/b.jpg' },
      headers: { accept: 'image/webp' },
      query: {},
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
    await expect(
      processPayload(req2 as never, reply2 as never, Buffer.from('image-b'), { options, sharpLimiter }),
    ).rejects.toBeInstanceOf(QueueFullError)

    expect(headers2.get('cache-control')).toBe('no-store')
    expect(req2.log.warn).toHaveBeenCalledTimes(1)

    releaseFirst()
    await expect(p1).resolves.toEqual(Buffer.from('encoded'))
  })

  it('strips body to empty Readable on HEAD for early no-format, bypass, post-metadata no-format, and error fallbacks', async () => {
    const createHeadReply = (contentType = 'image/png') => {
      const headers = new Map<string, unknown>([
        ['content-type', contentType],
      ])
      return {
        raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
        statusCode: 200,
        code: vi.fn().mockReturnThis(),
        header: vi.fn((k: string, v: unknown) => headers.set(k.toLowerCase(), v)),
        getHeader: vi.fn((k: string) => headers.get(k.toLowerCase())),
        removeHeader: vi.fn((k: string) => headers.delete(k.toLowerCase())),
        headers,
      }
    }

    // 1. Early no-format fallback
    const noFormatOpts = resolveOptions({
      compression: {
        jpeg: { enabled: false },
        png: { enabled: false },
      },
    })
    const earlyReply = createHeadReply()
    const earlyRes = await processPayload(
      {
        headers: { accept: 'image/gif' },
        query: {},
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        },
      } as never,
      earlyReply as never,
      Buffer.from('raw'),
      { options: noFormatOpts, isHead: true },
    )
    expect(earlyRes).toBeInstanceOf(Readable)
    expect(earlyReply.headers.get('content-length')).toBe(3)

    // 2. Animated / multi-page bypass
    const defaultOpts = resolveOptions({})
    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({
        width: 10,
        height: 10,
        format: 'webp',
        pages: 2,
      }),
    })
    const bypassReply = createHeadReply('image/webp')
    const bypassRes = await processPayload(
      {
        headers: { accept: 'image/webp' },
        query: {},
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        },
      } as never,
      bypassReply as never,
      Buffer.from('animated'),
      { options: defaultOpts, isHead: true },
    )
    expect(bypassRes).toBeInstanceOf(Readable)
    expect(bypassReply.headers.get('content-length')).toBe(8)

    // 3. Post-metadata no-format fallback
    const postNoFormatOpts = resolveOptions({
      compression: {
        avif: { enabled: false },
        webp: { enabled: false },
        jpeg: { enabled: true },
        png: { enabled: false },
      },
    })
    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockResolvedValue({ format: 'png', hasAlpha: true }),
    })
    const postReply = createHeadReply()
    const postRes = await processPayload(
      {
        headers: { accept: 'image/jpeg' },
        query: {},
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        },
      } as never,
      postReply as never,
      Buffer.from('alpha'),
      { options: postNoFormatOpts, isHead: true },
    )
    expect(postRes).toBeInstanceOf(Readable)
    expect(postReply.headers.get('content-length')).toBe(5)

    // 4. Error fallback
    sharpMock.mockReturnValueOnce({
      metadata: vi.fn().mockRejectedValue(new Error('corrupt')),
    })
    const errReply = createHeadReply()
    const errRes = await processPayload(
      {
        headers: { accept: 'image/webp' },
        query: {},
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        },
      } as never,
      errReply as never,
      Buffer.from('bad'),
      { options: defaultOpts, isHead: true },
    )
    expect(errRes).toBeInstanceOf(Readable)
    expect(errReply.headers.get('cache-control')).toBe('no-store')
    expect(errReply.headers.get('content-length')).toBe(3)
  })
})
