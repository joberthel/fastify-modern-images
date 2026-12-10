import type { FastifyReply, FastifyRequest } from 'fastify'
import type { CompressionConfig, ImageTransformRequest, ResolvedFastifyModernImagesOptions } from './types'
import type { NormalizedTransformParams } from './validation'
import { Buffer } from 'node:buffer'
import { computeDerivedEtag, isStream, matchesIfNoneMatch } from './negotiation'
import { validateRembgModel } from './providers/rembg'
import { sendNotModified } from './response'
import { readStreamWithLimit } from './stream'
import { isNonEmptyString, parseQuality } from './validation'

/**
 * Error thrown when an input image exceeds configured resource limits (e.g. pixel count).
 */
export class InputLimitExceededError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InputLimitExceededError'
  }
}

/**
 * Returns true if the error represents a fatal input-limit violation that should
 * propagate as an HTTP 500 rather than falling back to the unoptimized buffer.
 */
export function isFatalInputLimitError(err: unknown): boolean {
  if (err instanceof InputLimitExceededError) {
    return true
  }
  if (!(err instanceof Error)) {
    return false
  }
  const msg = err.message.toLowerCase()
  return msg.includes('pixel limit') || (msg.includes('exceeds') && msg.includes('limit'))
}

function parseContentLength(header: unknown): number | undefined {
  if (typeof header === 'number') {
    return Number.isFinite(header) && header >= 0
      ? header
      : undefined
  }
  if (typeof header === 'string') {
    const trimmed = header.trim()
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed)
      return Number.isSafeInteger(parsed)
        ? parsed
        : undefined
    }
  }
  return undefined
}

export async function readInputBuffer(payload: unknown, maxInputBytes: number): Promise<Buffer> {
  if (isStream(payload)) {
    return readStreamWithLimit(payload as unknown as NodeJS.ReadableStream, maxInputBytes)
  }

  const inputBuffer = payload as Buffer
  if (Buffer.isBuffer(inputBuffer) && inputBuffer.length > maxInputBytes) {
    throw new InputLimitExceededError(`Input buffer exceeded maximum allowed size of ${maxInputBytes} bytes`)
  }
  return inputBuffer
}

export function isWithinEarlyLimits(
  request: FastifyRequest<ImageTransformRequest>,
  reply: FastifyReply,
  payload: unknown,
  options: ResolvedFastifyModernImagesOptions,
): boolean {
  const contentLength = parseContentLength(reply.getHeader('content-length'))
  if (contentLength !== undefined && contentLength > options.maxInputBytes) {
    if (options.onLimitExceeded === 'passthrough') {
      request.log.warn(
        `Input payload Content-Length (${contentLength} bytes) exceeds maxInputBytes (${options.maxInputBytes}); passing through original payload.`,
      )
      return false
    }
    if (isStream(payload)) {
      ;(payload as { destroy?: () => void }).destroy?.()
    }
    throw new InputLimitExceededError(`Input payload exceeded maximum allowed size of ${options.maxInputBytes} bytes`)
  }

  if (Buffer.isBuffer(payload) && payload.length > options.maxInputBytes && options.onLimitExceeded === 'passthrough') {
    request.log.warn(
      `Input buffer (${payload.length} bytes) exceeds maxInputBytes (${options.maxInputBytes}); passing through original payload.`,
    )
    return false
  }
  return true
}

function isValidRembgModelForEtag(aiModel: string | undefined, allowedModels?: string[]): boolean {
  if (aiModel === undefined) {
    return true
  }
  try {
    validateRembgModel(aiModel, allowedModels)
    return true
  }
  catch {
    return false
  }
}

export interface EtagCheckInput {
  upstreamEtag: unknown
  ifNoneMatch: unknown
  accept: string
  compressionList: CompressionConfig[]
  request: FastifyRequest<ImageTransformRequest>
  options: ResolvedFastifyModernImagesOptions
  params: NormalizedTransformParams
  aiModel: string | undefined
}

function findMatchingDerivedEtag(input: EtagCheckInput): string | undefined {
  const { upstreamEtag, ifNoneMatch, accept, compressionList, request, options, params, aiModel } = input
  if (!isNonEmptyString(upstreamEtag) || !isNonEmptyString(ifNoneMatch)) {
    return undefined
  }
  if (!isValidRembgModelForEtag(aiModel, options.rembg.allowedModels)) {
    return undefined
  }

  for (const item of compressionList) {
    if (!item.enabled || !item.supported(accept)) {
      continue
    }
    const quality = parseQuality(request.query.quality ?? request.query.q, item.quality, options.quality)
    const candidateEtag = computeDerivedEtag(upstreamEtag, item.format, quality, params, aiModel)
    if (matchesIfNoneMatch(ifNoneMatch, candidateEtag)) {
      return candidateEtag
    }
  }

  return undefined
}

export function tryEarlyNotModified(
  reply: FastifyReply,
  payload: unknown,
  etagInput: EtagCheckInput,
  isHead: boolean,
): unknown {
  const earlyMatchedEtag = findMatchingDerivedEtag(etagInput)
  if (earlyMatchedEtag === undefined) {
    return undefined
  }
  if (isStream(payload)) {
    ;(payload as { destroy?: () => void }).destroy?.()
  }
  return sendNotModified(reply, earlyMatchedEtag, isHead)
}
