import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Buffer } from 'node:buffer'
import type { CoalescedPipelineResult } from './coalescing'
import type { ConcurrencyLimiter } from './providers/rembg'
import type { CompressionConfig, ImageTransformRequest, ResolvedFastifyModernImagesOptions } from './types'
import type { NormalizedTransformParams } from './validation'
import { buildCoalescingKey, coalesceTransformAndEncode } from './coalescing'
import { appendVaryHeader } from './negotiation'
import { InputLimitExceededError, isFatalInputLimitError, isWithinEarlyLimits, readInputBuffer, tryEarlyNotModified } from './preflight'
import { QueueFullError } from './providers/rembg'
import { processedReplies, resolveFallbackPayload, respond, toHeadPayload } from './response'
import { transform } from './transform'
import { normalizeTransformParams } from './validation'

export type { CoalescedPipelineResult }
export { InputLimitExceededError, isFatalInputLimitError, processedReplies, toHeadPayload }

export interface ProcessPayloadContext {
  options: ResolvedFastifyModernImagesOptions
  inFlight?: Map<string, Promise<CoalescedPipelineResult>>
  rembgLimiter?: ConcurrencyLimiter
  sharpLimiter?: ConcurrencyLimiter
  isHead?: boolean
}

function createDisconnectListener(
  request: FastifyRequest<ImageTransformRequest>,
  reply: FastifyReply,
): (onDisconnect: () => void) => () => void {
  const rawRequest = request.raw as {
    on?: (event: string, listener: () => void) => void
    off?: (event: string, listener: () => void) => void
    removeListener?: (event: string, listener: () => void) => void
    destroyed?: boolean
    complete?: boolean
  } | undefined

  return (onDisconnect: () => void): (() => void) => {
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
}

function handlePipelineError(
  err: unknown,
  request: FastifyRequest<ImageTransformRequest>,
  reply: FastifyReply,
  options: ResolvedFastifyModernImagesOptions,
): void {
  if (err instanceof QueueFullError) {
    request.log.warn(err)
    reply.header('Cache-Control', 'no-store')
    throw err
  }
  if (isFatalInputLimitError(err)) {
    if (options.onLimitExceeded === 'passthrough') {
      request.log.warn(err)
      return
    }
    throw err
  }
  request.log.error(err)
  reply.header('Cache-Control', 'no-store')
}

function resolveContext(
  optionsOrContext: ResolvedFastifyModernImagesOptions | ProcessPayloadContext,
): ProcessPayloadContext {
  return 'options' in optionsOrContext
    ? optionsOrContext
    : { options: optionsOrContext }
}

function resolveAiModel(
  request: FastifyRequest<ImageTransformRequest>,
  options: ResolvedFastifyModernImagesOptions,
): string | undefined {
  const ai = request.query.ai ?? request.query.a
  if (!options.rembg.enabled || typeof ai !== 'string') {
    return undefined
  }
  return ai.length > 0
    ? ai
    : options.rembg.model
}

function hasAcceptedFormat(
  request: FastifyRequest<ImageTransformRequest>,
  reply: FastifyReply,
  compressionList: CompressionConfig[],
  accept: string,
): boolean {
  if (compressionList.some(item => item.enabled && item.supported(accept))) {
    return true
  }
  request.log.warn(`No adequate format for image of type "${String(reply.getHeader('Content-Type') ?? '')}" was found.`)
  return false
}

interface ExecutePipelineInput {
  request: FastifyRequest<ImageTransformRequest>
  reply: FastifyReply
  inputBuffer: Buffer
  options: ResolvedFastifyModernImagesOptions
  compressionList: CompressionConfig[]
  accept: string
  params: NormalizedTransformParams
  aiModel: string | undefined
  upstreamEtag: unknown
  inFlight?: Map<string, Promise<CoalescedPipelineResult>>
  rembgLimiter?: ConcurrencyLimiter
  sharpLimiter?: ConcurrencyLimiter
  isHead: boolean
}

async function executeTransformPipeline(input: ExecutePipelineInput): Promise<unknown> {
  const { request, reply, inputBuffer, options, compressionList, accept, params, aiModel, upstreamEtag, inFlight, isHead } = input
  const { key, hasUpstreamEtag } = buildCoalescingKey({
    request,
    inputLength: inputBuffer.length,
    upstreamEtag,
    compressionList,
    accept,
    params,
    aiModel,
  })

  try {
    const result = await coalesceTransformAndEncode(
      key,
      async signal => transform({ ...input, signal }),
      {
        inFlight,
        attachDisconnectListener: createDisconnectListener(request, reply),
        inputBuffer: hasUpstreamEtag ? undefined : inputBuffer,
      },
    )

    return respond({
      request,
      reply,
      inputBuffer,
      result,
      accept,
      params,
      aiModel,
      isHead,
    })
  }
  catch (err) {
    handlePipelineError(err, request, reply, options)
    return resolveFallbackPayload(reply, inputBuffer, isHead)
  }
}

/**
 * Negotiates format, validates limits/304 preconditions, coalesces transformation,
 * and emits the HTTP response or fallback payload.
 */
export async function processPayload(
  request: FastifyRequest<ImageTransformRequest>,
  reply: FastifyReply,
  payload: unknown,
  optionsOrContext: ResolvedFastifyModernImagesOptions | ProcessPayloadContext,
): Promise<unknown> {
  const { options, inFlight, rembgLimiter, sharpLimiter, isHead = false } = resolveContext(optionsOrContext)
  reply.header('Vary', appendVaryHeader(reply.getHeader('Vary'), 'Accept'))

  const compressionList: CompressionConfig[] = Object.values(options.compression)
  const accept = request.headers.accept ?? ''
  if (!hasAcceptedFormat(request, reply, compressionList, accept)) {
    return resolveFallbackPayload(reply, payload, isHead)
  }

  const params = normalizeTransformParams(request.query, options.maxDimension, options.allowedDimensions)
  const aiModel = resolveAiModel(request, options)
  const upstreamEtag = reply.getHeader('etag')
  const earlyResponse = tryEarlyNotModified(reply, payload, {
    upstreamEtag,
    ifNoneMatch: request.headers['if-none-match'],
    accept,
    compressionList,
    request,
    options,
    params,
    aiModel,
  }, isHead)
  if (earlyResponse !== undefined) {
    return earlyResponse
  }

  if (!isWithinEarlyLimits(request, reply, payload, options)) {
    return resolveFallbackPayload(reply, payload, isHead)
  }

  const inputBuffer = await readInputBuffer(payload, options.maxInputBytes)
  return executeTransformPipeline({
    request,
    reply,
    inputBuffer,
    options,
    compressionList,
    accept,
    params,
    aiModel,
    upstreamEtag,
    inFlight,
    rembgLimiter,
    sharpLimiter,
    isHead,
  })
}
