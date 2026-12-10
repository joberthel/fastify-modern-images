import type { FastifyInstance } from 'fastify'
import type { Buffer } from 'node:buffer'
import fs from 'node:fs/promises'
import path from 'node:path'
import fastifyStatic from '@fastify/static'
import fastify from 'fastify'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import fastifyModernImages from '../src'

async function fetchImage(
  server: FastifyInstance,
  requestPath: string,
  accept = '',
): Promise<{ contentType: string, body: Buffer }> {
  const res = await server.inject({
    method: 'GET',
    url: requestPath,
    headers: {
      accept,
    },
  })
  const rawContentType = res.headers['content-type']
  let contentType = ''
  if (typeof rawContentType === 'string') {
    contentType = rawContentType
  }
  return { contentType, body: res.rawPayload }
}

async function fetch(server: FastifyInstance, requestPath: string, accept = ''): Promise<string> {
  const { contentType } = await fetchImage(server, requestPath, accept)
  return contentType
}

async function createDefaultServer(): Promise<FastifyInstance> {
  const server = fastify()

  server.register(fastifyModernImages)
  server.register(fastifyStatic, {
    root: path.join(__dirname, '../example/public'),
    prefix: '/',
  })

  server.get('/buffer.jpg', async (request, reply) => {
    const buffer = await fs.readFile(path.join(__dirname, '../example/public/test.jpg'))
    return reply.header('Content-Type', 'image/jpeg').send(buffer)
  })

  await server.ready()
  return server
}

describe('default behaviour - formats', () => {
  let server: FastifyInstance

  beforeAll(async () => {
    server = await createDefaultServer()
  })

  afterAll(async () => {
    await server.close()
  })

  it('should return avif', async () => {
    const { contentType, body } = await fetchImage(server, '/test.jpg', 'image/avif,image/webp')
    expect(contentType).toBe('image/avif')
    const meta = await sharp(body).metadata()
    expect(meta.format).toBe('heif')
  })

  it('should return webp', async () => {
    const { contentType, body } = await fetchImage(server, '/test.jpg', 'image/webp')
    expect(contentType).toBe('image/webp')
    const meta = await sharp(body).metadata()
    expect(meta.format).toBe('webp')
  })

  it('should return jpeg', async () => {
    const { contentType, body } = await fetchImage(server, '/test.jpg')
    expect(contentType).toBe('image/jpeg')
    const meta = await sharp(body).metadata()
    expect(meta.format).toBe('jpeg')
  })

  it('should return png', async () => {
    const { contentType, body } = await fetchImage(server, '/test-alpha.png')
    expect(contentType).toBe('image/png')
    const meta = await sharp(body).metadata()
    expect(meta.format).toBe('png')
  })

  it('should return png for opaque png when no modern format is accepted', async () => {
    const { contentType, body } = await fetchImage(server, '/test.png', 'image/png')
    expect(contentType).toBe('image/png')
    const meta = await sharp(body).metadata()
    expect(meta.format).toBe('png')
  })

  it('should work with buffer', async () => {
    const { contentType, body } = await fetchImage(server, '/buffer.jpg', 'image/avif,image/webp')
    expect(contentType).toBe('image/avif')
    const meta = await sharp(body).metadata()
    expect(meta.format).toBe('heif')
  })
})

describe('default behaviour - transformations', () => {
  let server: FastifyInstance

  beforeAll(async () => {
    server = await createDefaultServer()
  })

  afterAll(async () => {
    await server.close()
  })

  it('should return jpeg with transformation', async () => {
    const w150 = await fetchImage(server, '/test.jpg?width=150')
    expect(w150.contentType).toBe('image/jpeg')
    expect((await sharp(w150.body).metadata()).width).toBe(150)

    const h150 = await fetchImage(server, '/test.jpg?height=150')
    expect(h150.contentType).toBe('image/jpeg')
    expect((await sharp(h150.body).metadata()).height).toBe(150)

    const contain = await fetchImage(server, '/test.jpg?width=150&height=150&fit=contain')
    expect(contain.contentType).toBe('image/jpeg')
    const containMeta = await sharp(contain.body).metadata()
    expect(containMeta.width).toBe(150)
    expect(containMeta.height).toBe(150)

    const posLeft = await fetchImage(server, '/test.jpg?width=150&height=150&position=left')
    expect(posLeft.contentType).toBe('image/jpeg')
    const posLeftMeta = await sharp(posLeft.body).metadata()
    expect(posLeftMeta.width).toBe(150)
    expect(posLeftMeta.height).toBe(150)
  })

  it('should return jpeg with transformation and background', async () => {
    const { contentType, body } = await fetchImage(server, '/test.jpg?width=800&height=200&fit=contain&background=white')
    expect(contentType).toBe('image/jpeg')
    const meta = await sharp(body).metadata()
    expect(meta.width).toBe(800)
    expect(meta.height).toBe(200)
    const { data } = await sharp(body).raw().toBuffer({ resolveWithObject: true })
    expect(data[0]).toBeGreaterThan(240)
    expect(data[1]).toBeGreaterThan(240)
    expect(data[2]).toBeGreaterThan(240)
  })

  it('should return jpeg with rotation', async () => {
    const original = await fetchImage(server, '/test.jpg')
    const originalMeta = await sharp(original.body).metadata()

    for (const query of ['rotation=45', 'r=45']) {
      const { contentType, body } = await fetchImage(server, `/test.jpg?${query}`)
      expect(contentType).toBe('image/jpeg')
      const meta = await sharp(body).metadata()
      expect(meta.width).not.toBe(originalMeta.width)
      expect(meta.height).not.toBe(originalMeta.height)
    }
  })

  it('should return jpeg with rotation and background', async () => {
    const original = await fetchImage(server, '/test.jpg')
    const originalMeta = await sharp(original.body).metadata()

    for (const query of ['rotation=45&background=white', 'r=45&b=white']) {
      const { contentType, body } = await fetchImage(server, `/test.jpg?${query}`)
      expect(contentType).toBe('image/jpeg')
      const meta = await sharp(body).metadata()
      expect(meta.width).not.toBe(originalMeta.width)
      const { data } = await sharp(body).raw().toBuffer({ resolveWithObject: true })
      expect(data[0]).toBeGreaterThan(240)
      expect(data[1]).toBeGreaterThan(240)
      expect(data[2]).toBeGreaterThan(240)
    }
  })

  it('should return jpeg with different quality', async () => {
    const original = await fetchImage(server, '/test.jpg')

    for (const query of ['quality=3', 'q=3']) {
      const { contentType, body } = await fetchImage(server, `/test.jpg?${query}`)
      expect(contentType).toBe('image/jpeg')
      expect(body.length).toBeLessThan(original.body.length)
    }
  })

  it('should return trimmed jpeg', async () => {
    const original = await fetchImage(server, '/product.jpeg')
    const originalMeta = await sharp(original.body).metadata()

    for (const query of ['trim', 't', 'trim=true', 'trim=1']) {
      const { contentType, body } = await fetchImage(server, `/product.jpeg?${query}`)
      expect(contentType).toBe('image/jpeg')
      const meta = await sharp(body).metadata()
      expect(meta.width).toBeLessThan(originalMeta.width)
      expect(meta.height).toBeLessThan(originalMeta.height)
    }

    for (const query of [
      'trim=false',
      'trim=0',
      't=false',
      't=0',
    ]) {
      const { contentType, body } = await fetchImage(server, `/product.jpeg?${query}`)
      expect(contentType).toBe('image/jpeg')
      const meta = await sharp(body).metadata()
      expect(meta.width).toBe(originalMeta.width)
      expect(meta.height).toBe(originalMeta.height)
    }
  })
})

describe('guard behaviour', () => {
  let server: FastifyInstance

  beforeAll(async () => {
    server = fastify()

    server.register(fastifyModernImages, { regex: /^[^?]+$/ })
    server.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })

    await server.ready()
  })

  afterAll(async () => {
    await server.close()
  })

  it('should return avif', async () => {
    expect(await fetch(server, '/test.jpg?foo', 'image/avif,image/webp')).toBe('image/jpeg')
  })

  it('should return png', async () => {
    expect(await fetch(server, '/test.png?foo', 'image/avif,image/webp')).toBe('image/png')
  })
})

describe('passthrough behaviour', () => {
  let server: FastifyInstance

  beforeAll(async () => {
    server = fastify()

    server.register(fastifyModernImages, {
      compression: {
        jpeg: { enabled: false, format: 'jpeg' },
        webp: { enabled: false, format: 'webp' },
        avif: { enabled: false, format: 'avif' },
        png: { enabled: false, format: 'png' },
      },
    })
    server.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })

    await server.ready()
  })

  afterAll(async () => {
    await server.close()
  })

  it('should return jpeg', async () => {
    expect(await fetch(server, '/test.jpg', 'image/avif,image/webp')).toBe('image/jpeg')
  })
})

describe('immutability of defaults and format.options', () => {
  it('should not mutate defaults across plugin registrations', async () => {
    const server1 = fastify()
    server1.register(fastifyModernImages, {
      compression: {
        avif: { enabled: false, format: 'avif' },
      },
    })
    server1.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })

    const server2 = fastify()
    server2.register(fastifyModernImages)
    server2.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })

    const res1 = await server1.inject({
      method: 'GET',
      url: '/test.jpg',
      headers: { accept: 'image/avif,image/webp' },
    })
    expect(res1.headers['content-type']).toBe('image/webp')

    const res2 = await server2.inject({
      method: 'GET',
      url: '/test.jpg',
      headers: { accept: 'image/avif,image/webp' },
    })
    expect(res2.headers['content-type']).toBe('image/avif')

    await server1.close()
    await server2.close()
  })
})

describe('vary header', () => {
  it('sets Vary: Accept when processing an image', async () => {
    const server = fastify()
    server.register(fastifyModernImages)
    server.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })

    const res = await server.inject({
      method: 'GET',
      url: '/test.jpg',
      headers: { accept: 'image/webp' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('image/webp')
    expect(res.headers.vary).toBe('Accept')

    await server.close()
  })

  it('preserves existing Vary header values without duplicating Accept', async () => {
    const server = fastify()
    server.register(fastifyModernImages)
    server.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })

    server.get('/with-origin.jpg', (_request, reply) => {
      reply.header('Vary', 'Origin')
      return reply.sendFile('test.jpg')
    })
    server.get('/with-accept.jpg', (_request, reply) => {
      reply.header('Vary', 'Origin, accept')
      return reply.sendFile('test.jpg')
    })

    const resOrigin = await server.inject({
      method: 'GET',
      url: '/with-origin.jpg',
      headers: { accept: 'image/webp' },
    })
    expect(resOrigin.headers.vary).toBe('Origin, Accept')

    const resAccept = await server.inject({
      method: 'GET',
      url: '/with-accept.jpg',
      headers: { accept: 'image/webp' },
    })
    expect(resAccept.headers.vary).toBe('Origin, accept')

    await server.close()
  })

  it('does not set Vary: Accept on passthrough responses', async () => {
    const server = fastify()
    server.register(fastifyModernImages)
    server.get('/text', (_request, reply) => reply.type('text/plain').send('ok'))

    const res = await server.inject({
      method: 'GET',
      url: '/text',
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers.vary).toBeUndefined()

    await server.close()
  })
})

describe('issue #36: flatten, q=0, and early format check', () => {
  it('selects jpeg for alpha png when flattened with background', async () => {
    const server = fastify()
    server.register(fastifyModernImages)
    server.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })

    const res = await server.inject({
      method: 'GET',
      url: '/test-alpha.png?background=white',
      headers: { accept: 'image/jpeg' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('image/jpeg')

    await server.close()
  })

  it('respects Accept q=0 for avif and webp', async () => {
    const server = fastify()
    server.register(fastifyModernImages)
    server.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })

    const resAvifZero = await server.inject({
      method: 'GET',
      url: '/test.jpg',
      headers: { accept: 'image/avif;q=0, image/webp;q=0.8' },
    })
    expect(resAvifZero.statusCode).toBe(200)
    expect(resAvifZero.headers['content-type']).toBe('image/webp')

    const resBothZero = await server.inject({
      method: 'GET',
      url: '/test.jpg',
      headers: { accept: 'image/avif;q=0, image/webp;q=0' },
    })
    expect(resBothZero.statusCode).toBe(200)
    expect(resBothZero.headers['content-type']).toBe('image/jpeg')

    await server.close()
  })
})

describe('issue #87: transparent background colors preserve alpha', () => {
  it('preserves alpha and does not flatten to black for background=transparent and alpha < 1 colors', async () => {
    const server = fastify()
    server.register(fastifyModernImages)
    server.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })

    const transparentColors = [
      'transparent',
      '%2300000000',
      'rgba(0,0,0,0)',
      'hsla(0,0%,0%,0)',
      'rgba(255,0,0,0.5)',
    ]

    for (const bg of transparentColors) {
      const res = await server.inject({
        method: 'GET',
        url: `/test-alpha.png?width=200&height=100&fit=contain&background=${bg}`,
        headers: { accept: 'image/png' },
      })

      expect(res.statusCode).toBe(200)
      expect(res.headers['content-type']).toBe('image/png')
      const meta = await sharp(res.rawPayload).metadata()
      expect(meta.hasAlpha).toBe(true)

      // Top-left pixel (0, 0) in letterboxed contain padding should retain alpha < 255, not opaque black.
      const { data } = await sharp(res.rawPayload).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
      expect(data[3]).toBeLessThan(255)
    }

    await server.close()
  })

  it('does not negotiate an alpha PNG to JPEG when background is transparent', async () => {
    const server = fastify()
    server.register(fastifyModernImages)
    server.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })

    const res = await server.inject({
      method: 'GET',
      url: '/test-alpha.png?background=transparent',
      headers: { accept: 'image/jpeg' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')

    await server.close()
  })
})

describe('issue #89: prevent JPEG-to-PNG format inflation and size regression', () => {
  it('does not convert JPEG to PNG for legacy WebKit Accept header and still allows PNG when only PNG is accepted', async () => {
    const server = fastify()
    server.register(fastifyModernImages)
    server.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })
    await server.ready()

    const originalJpeg = await fs.readFile(path.join(__dirname, '../example/public/test.jpg'))

    const legacyRes = await server.inject({
      method: 'GET',
      url: '/test.jpg',
      headers: {
        accept: 'image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5',
      },
    })
    expect(legacyRes.statusCode).toBe(200)
    expect(legacyRes.headers['content-type']).not.toBe('image/png')
    expect(legacyRes.rawPayload.length).toBeLessThanOrEqual(originalJpeg.length)

    const pngOnlyRes = await server.inject({
      method: 'GET',
      url: '/test.jpg',
      headers: {
        accept: 'image/png',
      },
    })
    expect(pngOnlyRes.statusCode).toBe(200)
    expect(pngOnlyRes.headers['content-type']).toBe('image/png')

    await server.close()
  })

  it('returns the original JPEG buffer when untransformed re-encoding would regress size', async () => {
    const smallJpeg = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 3,
        background: { r: 100, g: 150, b: 200 },
      },
    })
      .jpeg({ quality: 20 })
      .toBuffer()

    const server = fastify()
    server.register(fastifyModernImages, {
      compression: {
        avif: { enabled: false },
        webp: { enabled: false },
      },
    })
    server.get('/small.jpg', async (_request, reply) => {
      return reply.header('Content-Type', 'image/jpeg').send(smallJpeg)
    })
    await server.ready()

    const res = await server.inject({
      method: 'GET',
      url: '/small.jpg',
      headers: {
        accept: 'image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5',
      },
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('image/jpeg')
    expect(res.rawPayload).toEqual(smallJpeg)

    await server.close()
  })
})

describe('browser Accept matrix and transparent contain padding', () => {
  it('negotiates expected formats for real browser Accept headers', async () => {
    const server = fastify()
    server.register(fastifyModernImages)
    server.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })
    await server.ready()

    const cases = [
      {
        name: 'Chrome',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        expectedType: 'image/avif',
      },
      {
        name: 'Firefox',
        accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5',
        expectedType: 'image/avif',
      },
      {
        name: 'Safari (WebP)',
        accept: 'image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5',
        expectedType: 'image/webp',
      },
      {
        name: 'Wildcard client (*/*)',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        expectedType: 'image/avif',
      },
      {
        name: 'Legacy IE (JPEG only)',
        accept: 'image/jpeg, application/x-ms-application, image/gif, image/pjpeg',
        expectedType: 'image/jpeg',
      },
    ]

    for (const testCase of cases) {
      const res = await server.inject({
        method: 'GET',
        url: '/test.jpg',
        headers: { accept: testCase.accept },
      })
      expect(res.statusCode, testCase.name).toBe(200)
      expect(res.headers['content-type'], testCase.name).toBe(testCase.expectedType)
      expect(res.headers.vary, testCase.name).toContain('Accept')
    }

    await server.close()
  })

  it('preserves transparent padding pixels for fit=contain&background=transparent', async () => {
    const server = fastify()
    server.register(fastifyModernImages)
    server.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })
    await server.ready()

    const res = await server.inject({
      method: 'GET',
      url: '/test-alpha.png?width=120&height=60&fit=contain&background=transparent',
      headers: { accept: 'image/webp' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('image/webp')
    const meta = await sharp(res.rawPayload).metadata()
    expect(meta.width).toBe(120)
    expect(meta.height).toBe(60)
    expect(meta.hasAlpha).toBe(true)
    const { data } = await sharp(res.rawPayload).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    expect(data[3]).toBe(0)

    await server.close()
  })
})
