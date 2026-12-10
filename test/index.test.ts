import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaults } from '../src/config'
import fastifyModernImages from '../src/index'
import * as rembg from '../src/providers/rembg'
import { respond } from '../src/response'
import * as transformModule from '../src/transform'
import { normalizeTransformParams } from '../src/validation'

type OnSendHook = (request: any, reply: any, payload: unknown) => Promise<unknown>

async function registerPlugin(opts = {}): Promise<OnSendHook> {
  let hook: OnSendHook | undefined
  const fakeFastify = {
    addHook: vi.fn((_name: string, fn: OnSendHook) => {
      hook = fn
    }),
  }
  await fastifyModernImages(fakeFastify as any, opts)
  return hook!
}

function createRequest(overrides: Record<string, unknown> = {}) {
  return {
    method: 'GET',
    raw: { url: '/image.jpg' },
    query: {},
    headers: { accept: 'image/webp' },
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    ...overrides,
  }
}

function createReply(contentType = 'image/jpeg') {
  const headers = new Map<string, unknown>([
    ['content-type', contentType],
  ])
  return {
    statusCode: 200,
    raw: Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false }),
    getHeader: vi.fn((key: string) => headers.get(key.toLowerCase())),
    header: vi.fn((key: string, val: unknown) => {
      headers.set(key.toLowerCase(), val)
    }),
    removeHeader: vi.fn((key: string) => {
      headers.delete(key.toLowerCase())
    }),
  }
}

let sampleJpeg: Buffer
let sampleAlphaPng: Buffer
let sampleBorderedPng: Buffer

beforeAll(async () => {
  // Noisy 80x40 JPEG so WebP conversion reliably compresses smaller than input
  const rawRgb = Buffer.alloc(80 * 40 * 3)
  for (let i = 0; i < rawRgb.length; i += 3) {
    rawRgb[i] = (i * 17) % 256
    rawRgb[i + 1] = (i * 31) % 256
    rawRgb[i + 2] = (i * 47) % 256
  }
  sampleJpeg = await sharp(rawRgb, {
    raw: { width: 80, height: 40, channels: 3 },
  })
    .jpeg({ quality: 95 })
    .toBuffer()

  sampleAlphaPng = await sharp({
    create: {
      width: 40,
      height: 20,
      channels: 4,
      background: { r: 20, g: 120, b: 220, alpha: 0.5 },
    },
  }).png().toBuffer()

  const redCenter = await sharp({
    create: {
      width: 20,
      height: 20,
      channels: 4,
      background: { r: 255, g: 0, b: 0, alpha: 1 },
    },
  }).png().toBuffer()

  sampleBorderedPng = await sharp({
    create: {
      width: 40,
      height: 40,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([
      { input: redCenter, left: 10, top: 10 },
    ])
    .png()
    .toBuffer()
})

describe('fastifyModernImages unit tests - passthrough and input', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('passes through when url does not match regex', async () => {
    const onSend = await registerPlugin({ regex: /^\/images\// })
    const payload = Buffer.from('raw')
    const result = await onSend(createRequest({
      raw: { url: '/other/a.jpg' },
    }), createReply(), payload)
    expect(result).toBe(payload)
  })

  it('passes through when payload or content-type is invalid', async () => {
    const onSend = await registerPlugin()
    const result = await onSend(createRequest(), createReply('text/plain'), 'hello')
    expect(result).toBe('hello')
  })

  it('reads stream payloads into a buffer and encodes output', async () => {
    const onSend = await registerPlugin()
    const mid = Math.floor(sampleJpeg.length / 2)
    const stream = Readable.from([
      sampleJpeg.subarray(0, mid),
      sampleJpeg.subarray(mid),
    ])
    const result = await onSend(createRequest(), createReply(), stream) as Buffer
    expect(Buffer.isBuffer(result)).toBe(true)
    const meta = await sharp(result).metadata()
    expect(meta.format).toBe('webp')
    expect(meta.width).toBe(80)
    expect(meta.height).toBe(40)
  })

  it('ignores ai/a query when rembg is disabled by default', async () => {
    const spy = vi.spyOn(rembg, 'removeBackground').mockResolvedValue(sampleAlphaPng)
    const onSend = await registerPlugin()

    await onSend(createRequest({
      query: { ai: 'u2net' },
    }), createReply(), sampleJpeg)
    expect(spy).not.toHaveBeenCalled()
  })

  it('calls removeBackground with default and custom model when rembg is enabled and ai/a query is set', async () => {
    const spy = vi.spyOn(rembg, 'removeBackground').mockResolvedValue(sampleAlphaPng)
    const onSend = await registerPlugin({
      rembg: {
        enabled: true,
        model: 'u2net',
        allowedModels: ['u2net', 'isnet'],
      },
    })

    const resDefault = await onSend(createRequest({
      query: { ai: '' },
    }), createReply(), sampleJpeg) as Buffer
    expect(spy).toHaveBeenCalledWith(sampleJpeg, 'u2net', expect.objectContaining({
      allowedModels: ['u2net', 'isnet'],
      timeoutMs: 30_000,
      concurrency: 2,
      maxQueueSize: 16,
    }))
    expect((await sharp(resDefault).metadata()).format).toBe('webp')

    await onSend(createRequest({
      query: { a: 'isnet' },
    }), createReply(), sampleJpeg)
    expect(spy).toHaveBeenCalledWith(sampleJpeg, 'isnet', expect.objectContaining({
      allowedModels: ['u2net', 'isnet'],
      timeoutMs: 30_000,
      concurrency: 2,
      maxQueueSize: 16,
    }))
  })

  it('defaults rembg.allowedModels to [model] and rejects unlisted models', async () => {
    const onSend = await registerPlugin({
      rembg: { enabled: true, model: 'u2net' },
    })
    const request = createRequest({
      query: { ai: 'isnet' },
    })
    const result = await onSend(request, createReply(), sampleJpeg)

    expect(result).toBe(sampleJpeg)
    expect(request.log.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'rembg model "isnet" is not in allowedModels',
      }),
    )
  })

  it('measures reduction against original inputLength before removeBackground', async () => {
    vi.spyOn(rembg, 'removeBackground').mockResolvedValue(sampleAlphaPng)
    const onSend = await registerPlugin({
      rembg: { enabled: true, model: 'u2net' },
    })

    const request = createRequest({
      query: { ai: '' },
    })
    const output = await onSend(request, createReply(), sampleJpeg) as Buffer
    const expectedReduction = Math.round((1 - output.length / sampleJpeg.length) * 100)
    expect(request.log.info).toHaveBeenCalledWith(
      expect.objectContaining({ reductionPct: expectedReduction }),
      'image transformed',
    )
  })

  it('logs error and falls back to original buffer when removeBackground rejects', async () => {
    const err = new Error('Invalid rembg model "../bad"')
    vi.spyOn(rembg, 'removeBackground').mockRejectedValue(err)
    const onSend = await registerPlugin({
      rembg: { enabled: true, model: 'u2net' },
    })

    const request = createRequest({
      query: { ai: '../bad' },
    })
    const result = await onSend(request, createReply(), sampleJpeg)

    expect(result).toBe(sampleJpeg)
    expect(request.log.error).toHaveBeenCalledWith(err)
  })

  it('logs 0% reduction when inputLength is 0', () => {
    const request = createRequest()
    const reply = createReply('image/jpeg')
    const params = normalizeTransformParams({})
    respond({
      request: request as never,
      reply: reply as never,
      inputBuffer: Buffer.alloc(0),
      result: {
        status: 'ok',
        output: Buffer.from('encoded'),
        format: defaults.compression.webp,
        quality: 84,
        derivedEtag: undefined,
      },
      accept: 'image/webp',
      params,
      aiModel: undefined,
      isHead: false,
    })
    expect(request.log.info).toHaveBeenCalledWith(
      {
        inputType: 'image/jpeg',
        outputType: 'image/webp',
        quality: 84,
        reductionPct: 0,
      },
      'image transformed',
    )
  })

  it('ignores non-string ai/a query values (e.g. array pollution) when rembg is enabled', async () => {
    const spy = vi.spyOn(rembg, 'removeBackground').mockResolvedValue(sampleAlphaPng)
    const onSend = await registerPlugin({
      rembg: { enabled: true, model: 'u2net' },
    })

    await onSend(createRequest({
      query: {
        ai: ['u2net', 'isnet'] as unknown as string,
      },
    }), createReply(), sampleJpeg)
    expect(spy).not.toHaveBeenCalled()

    await onSend(createRequest({
      query: {
        a: ['u2net', 'isnet'] as unknown as string,
      },
    }), createReply(), sampleJpeg)
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('fastifyModernImages unit tests - transforms and encoding', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('applies trim, rotate, resize, flatten, and sets response headers', async () => {
    const onSend = await registerPlugin()
    const req = createRequest({
      query: {
        t: '',
        width: '20',
        height: '30',
        fit: 'contain',
        position: 'top',
        background: 'red',
        rotation: '90',
        q: '9',
      },
    })
    const reply = createReply('image/png')

    const result = await onSend(req, reply, sampleBorderedPng) as Buffer
    const meta = await sharp(result).metadata()
    expect(meta.format).toBe('webp')
    expect(meta.width).toBe(20)
    expect(meta.height).toBe(30)
    expect(meta.hasAlpha).toBe(false)

    const { data } = await sharp(result).raw().toBuffer({ resolveWithObject: true })
    expect(data[0]).toBeGreaterThan(200)
    expect(data[1]).toBeLessThan(50)
    expect(data[2]).toBeLessThan(50)

    expect(reply.header).toHaveBeenCalledWith('Content-Type', 'image/webp')
    expect(reply.header).toHaveBeenCalledWith('Content-Length', result.length)
    expect(reply.header).toHaveBeenCalledWith('Vary', 'Accept')
    expect(reply.removeHeader).toHaveBeenCalledWith('etag')
    expect(req.log.info).toHaveBeenCalledTimes(1)
  })

  it('preserves dimensions and alpha when rotation, dimensions, and background are absent', async () => {
    const onSend = await registerPlugin()
    const result = await onSend(createRequest(), createReply('image/png'), sampleAlphaPng) as Buffer
    const meta = await sharp(result).metadata()
    expect(meta.format).toBe('webp')
    expect(meta.width).toBe(40)
    expect(meta.height).toBe(20)
    expect(meta.hasAlpha).toBe(true)
  })

  it('skips flatten and preserves alpha format negotiation for transparent background colors', async () => {
    const onSend = await registerPlugin()
    const transparentColors = [
      'transparent',
      '#0000',
      '#00000000',
      'rgba(0, 0, 0, 0)',
      'hsla(0, 0%, 0%, 0.5)',
    ]

    for (const background of transparentColors) {
      const req = createRequest({
        headers: { accept: 'image/png' },
        query: {
          width: '60',
          height: '60',
          fit: 'contain',
          rotation: '45',
          background,
        },
      })
      const reply = createReply('image/png')

      const result = await onSend(req, reply, sampleAlphaPng) as Buffer
      const meta = await sharp(result).metadata()
      expect(meta.format).toBe('png')
      expect(meta.width).toBe(60)
      expect(meta.height).toBe(60)
      expect(meta.hasAlpha).toBe(true)

      // When only JPEG is accepted, an alpha PNG with a transparent background must not be flattened to JPEG.
      const jpegReq = createRequest({
        headers: { accept: 'image/jpeg' },
        query: { background },
      })
      const jpegResult = await onSend(jpegReq, createReply('image/png'), sampleAlphaPng) as Buffer
      const jpegMeta = await sharp(jpegResult).metadata()
      expect(jpegMeta.format).toBe('png')
      expect(jpegMeta.hasAlpha).toBe(true)
    }
  })

  it('logs warning and returns buffer when no adequate format is found', async () => {
    const onSend = await registerPlugin({
      compression: {
        jpeg: { enabled: false, format: 'jpeg' },
        avif: { enabled: false, format: 'avif' },
        webp: { enabled: false, format: 'webp' },
        png: { enabled: false, format: 'png' },
      },
    })
    const req = createRequest()
    const result = await onSend(req, createReply('image/jpeg'), sampleJpeg)
    expect(result).toBe(sampleJpeg)
    expect(req.log.warn).toHaveBeenCalledWith('No adequate format for image of type "image/jpeg" was found.')
  })

  it('ignores false, 0, and non-string values for trim and t', async () => {
    const onSend = await registerPlugin()
    for (const query of [
      { trim: 'false' },
      { trim: '0' },
      { t: 'false' },
      { t: '0' },
      {
        trim: ['true'] as unknown as string,
      },
    ]) {
      const result = await onSend(createRequest({ query }), createReply('image/png'), sampleBorderedPng) as Buffer
      const meta = await sharp(result).metadata()
      expect(meta.width).toBe(40)
      expect(meta.height).toBe(40)
    }
  })

  it('skips second onSend hook when reply was already transformed', async () => {
    const transformSpy = vi.spyOn(transformModule, 'transform')
    const onSend1 = await registerPlugin()
    const onSend2 = await registerPlugin()
    const req = createRequest()
    const reply = createReply('image/jpeg')

    const firstResult = await onSend1(req, reply, sampleJpeg) as Buffer
    expect((await sharp(firstResult).metadata()).format).toBe('webp')
    expect(transformSpy).toHaveBeenCalledTimes(1)

    const secondResult = await onSend2(req, reply, firstResult)
    expect(secondResult).toBe(firstResult)
    expect(transformSpy).toHaveBeenCalledTimes(1)
  })

  it('allows second onSend hook when first hook did not transform', async () => {
    const transformSpy = vi.spyOn(transformModule, 'transform')
    const onSend1 = await registerPlugin({ regex: /^\/other\// })
    const onSend2 = await registerPlugin()
    const req = createRequest({
      raw: { url: '/image.jpg' },
    })
    const reply = createReply('image/jpeg')

    const firstResult = await onSend1(req, reply, sampleJpeg)
    expect(firstResult).toBe(sampleJpeg)
    expect(transformSpy).not.toHaveBeenCalled()

    const secondResult = await onSend2(req, reply, firstResult) as Buffer
    expect((await sharp(secondResult).metadata()).format).toBe('webp')
    expect(transformSpy).toHaveBeenCalledTimes(1)
  })

  it('sets derived ETag when upstream ETag is present and returns 304 on If-None-Match', async () => {
    const transformSpy = vi.spyOn(transformModule, 'transform')
    const onSend = await registerPlugin()
    const reply1 = createReply('image/jpeg')
    reply1.getHeader = vi.fn((name: string) => {
      if (name === 'Content-Type')
        return 'image/jpeg'
      if (name === 'etag')
        return '"upstream-123"'
      return undefined
    })

    const res1 = await onSend(createRequest(), reply1, sampleJpeg) as Buffer
    expect((await sharp(res1).metadata()).format).toBe('webp')
    const etagCall = vi.mocked(reply1.header).mock.calls.find(call => call[0] === 'ETag')
    expect(etagCall).toBeDefined()
    const derivedEtag = etagCall![1] as string
    expect(derivedEtag).toMatch(/^W\/"[\w-]+"$/)

    transformSpy.mockClear()
    const reply2 = createReply('image/jpeg') as ReturnType<typeof createReply> & { code: ReturnType<typeof vi.fn> }
    reply2.code = vi.fn()
    reply2.getHeader = vi.fn((name: string) => {
      if (name === 'Content-Type')
        return 'image/jpeg'
      if (name === 'etag')
        return '"upstream-123"'
      return undefined
    })
    const req2 = createRequest({
      headers: {
        'accept': 'image/webp',
        'if-none-match': derivedEtag,
      },
    })

    const res2 = await onSend(req2, reply2, sampleJpeg)
    expect(res2).toBe('')
    expect(reply2.code).toHaveBeenCalledWith(304)
    expect(reply2.header).toHaveBeenCalledWith('ETag', derivedEtag)
    expect(transformSpy).not.toHaveBeenCalled()
  })

  it('coalesces concurrent identical requests and cleans up on error', async () => {
    const transformSpy = vi.spyOn(transformModule, 'transform')
    const onSend = await registerPlugin()

    const [r1, r2] = await Promise.all([
      onSend(createRequest({
        raw: { url: '/same.jpg?w=40' },
        query: { w: '40' },
      }), createReply('image/jpeg'), sampleJpeg),
      onSend(createRequest({
        raw: { url: '/same.jpg?w=40' },
        query: { w: '40' },
      }), createReply('image/jpeg'), sampleJpeg),
    ]) as [Buffer, Buffer]

    expect(transformSpy).toHaveBeenCalledTimes(1)
    expect(r1).toEqual(r2)
    expect((await sharp(r1).metadata()).width).toBe(40)

    const corrupt = Buffer.from('corrupt-image-bytes')
    const failReq = createRequest({
      raw: { url: '/fail.jpg' },
    })
    const failReply = createReply('image/jpeg')
    const fallback = await onSend(failReq, failReply, corrupt)
    expect(fallback).toBe(corrupt)
    expect(failReq.log.error).toHaveBeenCalledTimes(1)
    expect(failReply.header).toHaveBeenCalledWith('Vary', 'Accept')
    expect(failReply.header).toHaveBeenCalledWith('Cache-Control', 'no-store')

    const recovered = await onSend(
      createRequest({
        raw: { url: '/fail.jpg' },
      }),
      createReply('image/jpeg'),
      sampleJpeg,
    ) as Buffer
    expect((await sharp(recovered).metadata()).format).toBe('webp')
  })

  it('passes sharpInputOptions to sharp and enforces limitInputPixels', async () => {
    const onSend = await registerPlugin({
      sharpInputOptions: { limitInputPixels: 1 },
    })

    await expect(
      onSend(createRequest(), createReply('image/jpeg'), sampleJpeg),
    ).rejects.toThrow(/pixel limit/i)
  })

  it('respects custom maxDimension and withoutEnlargement options', async () => {
    const onSend = await registerPlugin({ maxDimension: 500, withoutEnlargement: false })
    const invalidDimRes = await onSend(
      createRequest({
        query: { width: '500', height: '501' },
      }),
      createReply('image/jpeg'),
      sampleJpeg,
    ) as Buffer
    expect((await sharp(invalidDimRes).metadata()).width).toBe(80)

    const enlargedRes = await onSend(
      createRequest({
        query: { width: '500' },
      }),
      createReply('image/jpeg'),
      sampleJpeg,
    ) as Buffer
    expect((await sharp(enlargedRes).metadata()).width).toBe(500)
  })

  it('sets Vary: Accept on early no-format fallback but not when gated out', async () => {
    const onSend = await registerPlugin({
      regex: /^\/images\//,
      compression: {
        jpeg: { enabled: false },
        png: { enabled: false },
      },
      verifyRequest: req => req.raw.url !== '/images/blocked.jpg',
    })

    const noFormatReply = createReply('image/jpeg')
    const noFormatRes = await onSend(
      createRequest({
        raw: { url: '/images/photo.jpg' },
        headers: { accept: 'image/gif' },
      }),
      noFormatReply,
      sampleJpeg,
    )
    expect(noFormatRes).toBe(sampleJpeg)
    expect(noFormatReply.header).toHaveBeenCalledWith('Vary', 'Accept')

    const nonMatchingUrlReply = createReply('image/jpeg')
    await onSend(
      createRequest({
        raw: { url: '/other/photo.jpg' },
      }),
      nonMatchingUrlReply,
      sampleJpeg,
    )
    expect(nonMatchingUrlReply.header).not.toHaveBeenCalled()

    const blockedReply = createReply('image/jpeg')
    await onSend(
      createRequest({
        raw: { url: '/images/blocked.jpg' },
      }),
      blockedReply,
      sampleJpeg,
    )
    expect(blockedReply.header).not.toHaveBeenCalled()
  })
})

describe('fastifyModernImages unit tests - HEAD requests', () => {
  type OnRequestHook = (request: any) => Promise<void>

  async function registerHooks(opts = {}): Promise<{ onRequest: OnRequestHook, onSend: OnSendHook }> {
    let onRequest: OnRequestHook | undefined
    let onSend: OnSendHook | undefined
    const fakeFastify = {
      addHook: vi.fn((name: string, fn: any) => {
        if (name === 'onRequest') {
          onRequest = fn
        }
        else if (name === 'onSend') {
          onSend = fn
        }
      }),
    }
    await fastifyModernImages(fakeFastify as any, opts)
    return { onRequest: onRequest!, onSend: onSend! }
  }

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('converts matching HEAD request to GET in onRequest and restores HEAD in onSend with empty stream', async () => {
    const { onRequest, onSend } = await registerHooks()
    const raw = { url: '/image.jpg', method: 'HEAD' }
    const request = createRequest({
      get method() {
        return raw.method
      },
      raw,
    })
    const reply = createReply('image/jpeg')

    await onRequest(request)
    expect(raw.method).toBe('GET')

    const expectedOutput = await sharp(sampleJpeg).autoOrient().toFormat('webp', { quality: 84 }).toBuffer()
    const result = await onSend(request, reply, sampleJpeg)
    expect(raw.method).toBe('HEAD')
    expect(reply.header).toHaveBeenCalledWith('Content-Type', 'image/webp')
    expect(reply.header).toHaveBeenCalledWith('Content-Length', expectedOutput.length)
    expect(result).toBeInstanceOf(Readable)
  })

  it('skips non-matching URLs in onRequest and strips body on non-200 or verifyRequest=false HEAD', async () => {
    const { onRequest, onSend } = await registerHooks({
      regex: /^\/images\//,
      verifyRequest: vi.fn().mockResolvedValue(false),
    })

    const nonMatchingRaw = { url: '/other', method: 'HEAD' }
    const nonMatchingReq = createRequest({ method: 'HEAD', raw: nonMatchingRaw })
    await onRequest(nonMatchingReq)
    expect(nonMatchingRaw.method).toBe('HEAD')

    const raw = { url: '/images/a.jpg', method: 'HEAD' }
    const request = createRequest({
      get method() {
        return raw.method
      },
      raw,
    })
    await onRequest(request)

    const stream = Readable.from([
      Buffer.from('chunk'),
    ])
    const destroySpy = vi.spyOn(stream, 'destroy')
    const reply = createReply('image/jpeg')

    const result = await onSend(request, reply, stream)
    expect(raw.method).toBe('HEAD')
    expect(destroySpy).toHaveBeenCalled()
    expect(result).toBeInstanceOf(Readable)

    // Non-200 HEAD with Buffer payload sets Content-Length and returns empty stream
    const raw2 = { url: '/images/a.jpg', method: 'HEAD' }
    const request2 = createRequest({
      get method() {
        return raw2.method
      },
      raw: raw2,
    })
    await onRequest(request2)
    const reply404 = createReply('application/json')
    reply404.statusCode = 404
    const result404 = await onSend(request2, reply404, Buffer.from('not found'))
    expect(reply404.header).toHaveBeenCalledWith('Content-Length', 9)
    expect(result404).toBeInstanceOf(Readable)

    const nullResult = await onSend(request2, reply404, null)
    expect(nullResult).toBeNull()

    const reply204 = createReply('image/jpeg')
    reply204.statusCode = 204
    const result204 = await onSend(request2, reply204, Buffer.from(''))
    expect(reply204.header).not.toHaveBeenCalled()
    expect(result204).toBeInstanceOf(Readable)
  })
})
