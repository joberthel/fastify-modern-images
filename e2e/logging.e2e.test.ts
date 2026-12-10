import type { FastifyInstance } from 'fastify'
import path from 'node:path'
import fastifyStatic from '@fastify/static'
import fastify from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import fastifyModernImages from '../src'

describe('request logging', () => {
  let server: FastifyInstance
  const infoEntries: Array<{ fields: Record<string, unknown>, message?: string }> = []

  beforeAll(async () => {
    server = fastify()
    server.addHook('onRequest', async (request) => {
      vi.spyOn(request.log, 'info').mockImplementation((...args: unknown[]) => {
        if (typeof args[0] === 'object' && args[0] !== null) {
          infoEntries.push({
            fields: args[0] as Record<string, unknown>,
            message: typeof args[1] === 'string'
              ? args[1]
              : undefined,
          })
        }
      })
    })
    server.register(fastifyModernImages)
    server.register(fastifyStatic, {
      root: path.join(__dirname, '../example/public'),
      prefix: '/',
    })
    await server.ready()
  })

  afterAll(async () => {
    await server.close()
  })

  it('logs structured metadata object for image transformations', async () => {
    infoEntries.length = 0

    const res = await server.inject({
      method: 'GET',
      url: '/test.jpg',
      headers: {
        accept: 'image/webp',
      },
    })

    expect(res.statusCode).toBe(200)
    const entry = infoEntries.find(item => item.message === 'image transformed')
    expect(entry).toBeDefined()
    expect(entry?.fields).toEqual({
      inputType: 'image/jpeg',
      outputType: 'image/webp',
      quality: 84,
      reductionPct: expect.any(Number),
    })
  })
})
