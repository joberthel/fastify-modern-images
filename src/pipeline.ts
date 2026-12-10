import type { FastifyReply, FastifyRequest } from 'fastify'
import type { ConcurrencyLimiter } from './providers/rembg'
import type { CompressionConfig, ImageTransformRequest, ResolvedFastifyModernImagesOptions } from './types'
import type { NormalizedTransformParams } from './validation'
import { Buffer } from 'node:buffer'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import { appendVaryHeader, computeDerivedEtag, getBestFormat, isMediaTypeAccepted, isStream, matchesIfNoneMatch } from './negotiation'
import { QueueFullError, removeBackground, validateRembgModel } from './providers/rembg'
import { readStreamWithLimit } from './stream'
import { isNonEmptyString, isTransparentBackground, normalizeTransformParams, parseQuality } from './validation'

export const processedReplies = new WeakSet<FastifyReply>()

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

function applyResize(
  instance: sharp.Sharp,
  params: NormalizedTransformParams,
  options: Pick<ResolvedFastifyModernImagesOptions, 'withoutEnlargement'>,
): void {
  if (params.width === null && params.height === null) {
    return
  }

  instance.resize(params.width, params.height, {
    fit: params.fit,
    position: params.position,
    background: params.background,
    withoutEnlargement: options.withoutEnlargement,
  })
}

function shouldFlattenBackground(background?: string): boolean {
  return isNonEmptyString(background) && !isTransparentBackground(background)
}

function applySharpTransforms(
  instance: sharp.Sharp,
  params: NormalizedTransformParams,
  options: Pick<ResolvedFastifyModernImagesOptions, 'withoutEnlargement'>,
): void {
  // Always auto-orient images from their EXIF orientation tag before any explicit
  // rotation, since sharp.rotate(angle) ignores EXIF orientation.
  instance.autoOrient()
  if (params.rotation !== undefined) {
    instance.rotate(params.rotation, { background: params.background })
  }
  applyResize(instance, params, options)

  if (shouldFlattenBackground(params.background)) {
    instance.flatten({ background: params.background })
  }
}

function parseContentLength(header: unknown): number | undefined {
  if (typeof header === 'number') {
    if (Number.isFinite(header) && header >= 0) {
      return header
    }
    return undefined
  }
  if (typeof header === 'string') {
    const trimmed = header.trim()
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed)
      if (Number.isSafeInteger(parsed)) {
        return parsed
      }
    }
  }
  return undefined
}

async function readInputBuffer(
  payload: unknown,
  maxInputBytes: number,
): Promise<Buffer> {
  if (isStream(payload)) {
    return readStreamWithLimit(payload as unknown as NodeJS.ReadableStream, maxInputBytes)
  }

  const inputBuffer = payload as Buffer
  if (Buffer.isBuffer(inputBuffer) && inputBuffer.length > maxInputBytes) {
    throw new InputLimitExceededError(`Input buffer exceeded maximum allowed size of ${maxInputBytes} bytes`)
  }
  return inputBuffer
}

export type CoalescedPipelineResult
  = | {
    status: 'ok'
    output: Buffer
    format: CompressionConfig
    quality: number | undefined
    derivedEtag: string | undefined
    metadataFormat?: string
    oriented?: boolean
  }
  | {
    status: 'no-format'
  }
  | {
    status: 'bypass'
  }

function buildCoalescingKey(
  request: FastifyRequest<ImageTransformRequest>,
  inputLength: number,
  upstreamEtag: unknown,
  compressionList: CompressionConfig[],
  accept: string,
  params: NormalizedTransformParams,
  aiModel: string | undefined,
): { key: string, hasUpstreamEtag: boolean } {
  const rawUrl = request.raw?.url ?? ''
  const queryIndex = rawUrl.indexOf('?')
  const pathname = queryIndex === -1
    ? rawUrl
    : rawUrl.slice(0, queryIndex)
  const hasUpstreamEtag = typeof upstreamEtag === 'string' && upstreamEtag.length > 0
  const inputIdentity = hasUpstreamEtag
    ? `etag:${upstreamEtag}`
    : `len:${inputLength}`
  const acceptedFormats = compressionList
    .filter(item => item.enabled && item.supported(accept))
    .map(item => item.format)
    .join(',')
  const rawQuality = String(request.query.quality ?? request.query.q ?? '')

  return {
    key: [
      pathname,
      inputIdentity,
      acceptedFormats,
      JSON.stringify(params),
      aiModel ?? '',
      rawQuality,
    ].join('|'),
    hasUpstreamEtag,
  }
}

interface InFlightState {
  controller: AbortController
  activeWaiters: number
}

interface InFlightBucketEntry {
  slotKey: string
  promise: Promise<CoalescedPipelineResult>
  state: InFlightState
  inputBuffer: Buffer
}

let nextCoalescingSlotId = 0
const inFlightStates = new WeakMap<Promise<CoalescedPipelineResult>, InFlightState>()
const inFlightBuckets = new WeakMap<
  Map<string, Promise<CoalescedPipelineResult>>,
  Map<string, InFlightBucketEntry[]>
>()

function removeBucketEntry(
  inFlight: Map<string, Promise<CoalescedPipelineResult>>,
  baseKey: string,
  slotKey: string,
): void {
  const buckets = inFlightBuckets.get(inFlight)
  const entries = buckets?.get(baseKey)
  if (!buckets || !entries) {
    return
  }
  const remaining = entries.filter(entry => entry.slotKey !== slotKey)
  if (remaining.length === 0) {
    buckets.delete(baseKey)
  }
  else {
    buckets.set(baseKey, remaining)
  }
}

function acquireInFlightEntry(
  baseKey: string,
  inFlight: Map<string, Promise<CoalescedPipelineResult>>,
  runTransformAndEncode: (signal: AbortSignal) => Promise<CoalescedPipelineResult>,
  inputBuffer?: Buffer,
): { slotKey: string, promise: Promise<CoalescedPipelineResult>, state: InFlightState } {
  if (inputBuffer === undefined) {
    let promise = inFlight.get(baseKey)
    let state: InFlightState
    if (!promise) {
      const controller = new AbortController()
      state = { controller, activeWaiters: 0 }
      promise = runTransformAndEncode(controller.signal)
      inFlightStates.set(promise, state)
      inFlight.set(baseKey, promise)
    }
    else {
      state = inFlightStates.get(promise)!
    }
    return { slotKey: baseKey, promise, state }
  }

  let buckets = inFlightBuckets.get(inFlight)
  if (!buckets) {
    buckets = new Map<string, InFlightBucketEntry[]>()
    inFlightBuckets.set(inFlight, buckets)
  }
  let entries = buckets.get(baseKey)
  const existing = entries?.find(entry => entry.inputBuffer.equals(inputBuffer))
  if (existing) {
    return { slotKey: existing.slotKey, promise: existing.promise, state: existing.state }
  }

  const slotKey = entries && entries.length > 0
    ? `${baseKey}#${nextCoalescingSlotId++}`
    : baseKey
  const controller = new AbortController()
  const state: InFlightState = { controller, activeWaiters: 0 }
  const promise = runTransformAndEncode(controller.signal)
  inFlight.set(slotKey, promise)
  if (!entries) {
    entries = []
    buckets.set(baseKey, entries)
  }
  entries.push({ slotKey, promise, state, inputBuffer })
  return { slotKey, promise, state }
}

interface CoalesceOptions {
  inFlight?: Map<string, Promise<CoalescedPipelineResult>>
  attachDisconnectListener: (onDisconnect: () => void) => () => void
  inputBuffer?: Buffer
}

async function coalesceTransformAndEncode(
  key: string,
  runTransformAndEncode: (signal: AbortSignal) => Promise<CoalescedPipelineResult>,
  { inFlight, attachDisconnectListener, inputBuffer }: CoalesceOptions,
): Promise<CoalescedPipelineResult> {
  if (!inFlight) {
    const controller = new AbortController()
    const detach = attachDisconnectListener(() => controller.abort())
    try {
      return await runTransformAndEncode(controller.signal)
    }
    finally {
      detach()
    }
  }

  const { slotKey, promise, state } = acquireInFlightEntry(
    key,
    inFlight,
    runTransformAndEncode,
    inputBuffer,
  )

  let waiterRemoved = false
  state.activeWaiters += 1

  const detach = attachDisconnectListener(() => {
    if (waiterRemoved) {
      return
    }
    waiterRemoved = true
    state.activeWaiters -= 1
    if (state.activeWaiters <= 0) {
      state.controller.abort()
    }
  })

  try {
    return await promise
  }
  finally {
    detach()
    if (!waiterRemoved) {
      waiterRemoved = true
      state.activeWaiters -= 1
    }
    if (inFlight.get(slotKey) === promise) {
      inFlight.delete(slotKey)
      removeBucketEntry(inFlight, key, slotKey)
    }
  }
}

function resolveOriginalContentType(reply: FastifyReply, metadataFormat?: string): string {
  const rawInputType = String(reply.getHeader('Content-Type') ?? '').split(';', 1)[0].trim().toLowerCase()
  if (rawInputType.length > 0) {
    return rawInputType
  }
  if (metadataFormat === undefined || metadataFormat === '') {
    return ''
  }
  const normalizedFormat = metadataFormat === 'heif'
    ? 'avif'
    : metadataFormat
  return `image/${normalizedFormat}`
}

function isOriginalFormatAccepted(accept: string, reply: FastifyReply, metadataFormat?: string): boolean {
  if (accept === '') {
    return true
  }
  const originalContentType = resolveOriginalContentType(reply, metadataFormat)
  return originalContentType !== '' && isMediaTypeAccepted(accept, originalContentType)
}

function hasTransformations(
  request: FastifyRequest<ImageTransformRequest>,
  params: NormalizedTransformParams,
  aiModel: string | undefined,
  oriented: boolean,
): boolean {
  return (
    params.width !== null
    || params.height !== null
    || params.rotation !== undefined
    || params.trim
    || isNonEmptyString(params.background)
    || aiModel !== undefined
    || isNonEmptyString(request.query.quality)
    || isNonEmptyString(request.query.q)
    || oriented
  )
}

/**
 * Converts a response payload into an empty Readable stream for HEAD requests,
 * destroying any upstream stream and preserving Content-Length for buffered payloads.
 */
export function toHeadPayload(reply: FastifyReply, payload: unknown): unknown {
  if (isStream(payload)) {
    ;(payload as { destroy?: () => void }).destroy?.()
    return Readable.from([])
  }

  if (Buffer.isBuffer(payload) || typeof payload === 'string') {
    if (
      reply.statusCode !== 204
      && reply.statusCode !== 304
      && reply.getHeader('content-length') === undefined
    ) {
      reply.header('Content-Length', Buffer.byteLength(payload))
    }
    return Readable.from([])
  }

  return payload
}

function sendEncodedReply(
  request: FastifyRequest<ImageTransformRequest>,
  reply: FastifyReply,
  output: Buffer,
  format: CompressionConfig,
  quality: number | undefined,
  inputLength: number,
  derivedEtag: string | undefined,
  isHead: boolean,
): Buffer | Readable {
  const inputType = String(reply.getHeader('Content-Type') ?? '')
  const reduction = inputLength > 0
    ? Math.round((1 - output.length / inputLength) * 100)
    : 0
  request.log.info(
    `Input: ${inputType}, Output: ${format.contentType}, Quality: ${String(quality ?? '')}, Reduction: ${reduction}%`,
  )

  reply.header('Content-Type', format.contentType)
  reply.header('Content-Length', output.length)
  if (derivedEtag !== undefined) {
    reply.header('ETag', derivedEtag)
  }
  else {
    reply.removeHeader('etag')
  }
  reply.removeHeader('accept-ranges')

  processedReplies.add(reply)

  return isHead
    ? Readable.from([])
    : output
}

function sendNotModified(reply: FastifyReply, etag: string, isHead: boolean): string | Readable {
  reply.code(304)
  reply.header('ETag', etag)
  reply.removeHeader('Content-Length')
  reply.removeHeader('accept-ranges')
  processedReplies.add(reply)
  return isHead
    ? Readable.from([])
    : ''
}

function findMatchingDerivedEtag(
  upstreamEtag: unknown,
  ifNoneMatch: unknown,
  accept: string,
  compressionList: CompressionConfig[],
  request: FastifyRequest<ImageTransformRequest>,
  options: ResolvedFastifyModernImagesOptions,
  params: NormalizedTransformParams,
  aiModel: string | undefined,
): string | undefined {
  if (
    typeof upstreamEtag !== 'string'
    || upstreamEtag.length === 0
    || typeof ifNoneMatch !== 'string'
    || ifNoneMatch.length === 0
  ) {
    return undefined
  }

  if (aiModel !== undefined) {
    try {
      validateRembgModel(aiModel, options.rembg.allowedModels)
    }
    catch {
      return undefined
    }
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

export async function processPayload(
  request: FastifyRequest<ImageTransformRequest>,
  reply: FastifyReply,
  payload: unknown,
  options: ResolvedFastifyModernImagesOptions,
  inFlight?: Map<string, Promise<CoalescedPipelineResult>>,
  rembgLimiter?: ConcurrencyLimiter,
  isHead: boolean = false,
  sharpLimiter?: ConcurrencyLimiter,
): Promise<unknown> {
  reply.header('Vary', appendVaryHeader(reply.getHeader('Vary'), 'Accept'))

  const compressionList: CompressionConfig[] = Object.values(options.compression)
  const accept = request.headers.accept ?? ''
  if (!compressionList.some(item => item.enabled && item.supported(accept))) {
    const inputType = String(reply.getHeader('Content-Type') ?? '')
    request.log.warn(`No adequate format for image of type "${inputType}" was found.`)
    return isHead
      ? toHeadPayload(reply, payload)
      : payload
  }

  const params = normalizeTransformParams(request.query, options.maxDimension, options.allowedDimensions)
  const ai = request.query.ai ?? request.query.a
  const aiModel = options.rembg.enabled && typeof ai === 'string'
    ? (ai.length > 0
        ? ai
        : options.rembg.model)
    : undefined

  const upstreamEtag = reply.getHeader('etag')
  const earlyMatchedEtag = findMatchingDerivedEtag(
    upstreamEtag,
    request.headers['if-none-match'],
    accept,
    compressionList,
    request,
    options,
    params,
    aiModel,
  )
  if (earlyMatchedEtag !== undefined) {
    if (isStream(payload)) {
      ;(payload as { destroy?: () => void }).destroy?.()
    }
    return sendNotModified(reply, earlyMatchedEtag, isHead)
  }

  const contentLength = parseContentLength(reply.getHeader('content-length'))
  if (contentLength !== undefined && contentLength > options.maxInputBytes) {
    if (options.onLimitExceeded === 'passthrough') {
      request.log.warn(
        `Input payload Content-Length (${contentLength} bytes) exceeds maxInputBytes (${options.maxInputBytes}); passing through original payload.`,
      )
      return isHead
        ? toHeadPayload(reply, payload)
        : payload
    }
    if (isStream(payload)) {
      ;(payload as { destroy?: () => void }).destroy?.()
    }
    throw new InputLimitExceededError(
      `Input payload exceeded maximum allowed size of ${options.maxInputBytes} bytes`,
    )
  }

  if (Buffer.isBuffer(payload) && payload.length > options.maxInputBytes && options.onLimitExceeded === 'passthrough') {
    request.log.warn(
      `Input buffer (${payload.length} bytes) exceeds maxInputBytes (${options.maxInputBytes}); passing through original payload.`,
    )
    return isHead
      ? toHeadPayload(reply, payload)
      : payload
  }

  const inputBuffer = await readInputBuffer(payload, options.maxInputBytes)
  const inputLength = inputBuffer.length

  const { key, hasUpstreamEtag } = buildCoalescingKey(
    request,
    inputLength,
    upstreamEtag,
    compressionList,
    accept,
    params,
    aiModel,
  )

  const rawRequest = request.raw as {
    on?: (event: string, listener: () => void) => void
    off?: (event: string, listener: () => void) => void
    removeListener?: (event: string, listener: () => void) => void
    destroyed?: boolean
    complete?: boolean
  } | undefined

  const attachDisconnectListener = (onDisconnect: () => void): (() => void) => {
    const onRequestClose = () => {
      if (rawRequest?.destroyed === true || rawRequest?.complete === false || reply.raw?.writableEnded !== true) {
        onDisconnect()
      }
    }

    if (rawRequest?.destroyed === true) {
      onDisconnect()
      return () => {}
    }

    if (typeof rawRequest?.on === 'function') {
      rawRequest.on('close', onRequestClose)
    }

    return () => {
      if (typeof rawRequest?.off === 'function') {
        rawRequest.off('close', onRequestClose)
      }
      else if (typeof rawRequest?.removeListener === 'function') {
        rawRequest.removeListener('close', onRequestClose)
      }
    }
  }

  try {
    const result = await coalesceTransformAndEncode(key, async (signal) => {
      const buffer = aiModel !== undefined
        ? await removeBackground(inputBuffer, aiModel, {
            allowedModels: options.rembg.allowedModels,
            timeoutMs: options.rembg.timeoutMs,
            concurrency: options.rembg.concurrency,
            maxQueueSize: options.rembg.maxQueueSize,
            limiter: rembgLimiter,
            endpoint: options.rembg.endpoint,
            maxOutputBytes: options.maxInputBytes,
            signal,
          })
        : inputBuffer

      const runSharp = sharpLimiter ?? (async <T>(fn: () => Promise<T>) => fn())

      return runSharp(async () => {
        const instance = sharp(buffer, options.sharpInputOptions)

        if (params.trim) {
          instance.trim()
        }

        const metadata = await instance.metadata()
        if (metadata.pages !== undefined && metadata.pages > 1) {
          return { status: 'bypass' }
        }
        const flattened = shouldFlattenBackground(params.background)
        const format = getBestFormat(accept, metadata, compressionList, flattened)

        if (format === undefined) {
          return { status: 'no-format' }
        }

        const quality = parseQuality(request.query.quality ?? request.query.q, format.quality, options.quality)
        const derivedEtag = typeof upstreamEtag === 'string' && upstreamEtag.length > 0
          ? computeDerivedEtag(upstreamEtag, format.format, quality, params, aiModel)
          : undefined

        applySharpTransforms(instance, params, options)
        const output = await instance.toFormat(format.format, { ...format.options, quality }).toBuffer()
        const oriented = metadata.orientation !== undefined && metadata.orientation > 1

        return {
          status: 'ok',
          output,
          format,
          quality,
          derivedEtag,
          metadataFormat: metadata.format,
          oriented,
        }
      })
    }, {
      inFlight,
      attachDisconnectListener,
      inputBuffer: hasUpstreamEtag ? undefined : inputBuffer,
    })

    if (result.status === 'bypass') {
      return isHead
        ? toHeadPayload(reply, inputBuffer)
        : inputBuffer
    }

    if (result.status === 'no-format') {
      const inputType = String(reply.getHeader('Content-Type') ?? '')
      request.log.warn(`No adequate format for image of type "${inputType}" was found.`)
      return isHead
        ? toHeadPayload(reply, inputBuffer)
        : inputBuffer
    }

    const { output, format, quality, derivedEtag, metadataFormat, oriented = false } = result
    if (
      output.length >= inputLength
      && !hasTransformations(request, params, aiModel, oriented)
      && isOriginalFormatAccepted(accept, reply, metadataFormat)
    ) {
      return isHead
        ? toHeadPayload(reply, inputBuffer)
        : inputBuffer
    }
    if (derivedEtag !== undefined && matchesIfNoneMatch(request.headers['if-none-match'], derivedEtag)) {
      return sendNotModified(reply, derivedEtag, isHead)
    }

    return sendEncodedReply(request, reply, output, format, quality, inputLength, derivedEtag, isHead)
  }
  catch (err) {
    if (err instanceof QueueFullError) {
      request.log.warn(err)
      reply.header('Cache-Control', 'no-store')
      throw err
    }
    if (isFatalInputLimitError(err)) {
      if (options.onLimitExceeded === 'passthrough') {
        request.log.warn(err)
        return isHead
          ? toHeadPayload(reply, inputBuffer)
          : inputBuffer
      }
      throw err
    }
    request.log.error(err)
    reply.header('Cache-Control', 'no-store')
    return isHead
      ? toHeadPayload(reply, inputBuffer)
      : inputBuffer
  }
}
