import type { FastifyReply, FastifyRequest } from 'fastify'
import type { CoalescedPipelineResult } from './coalescing'
import type { CompressionConfig, ImageTransformRequest } from './types'
import type { NormalizedTransformParams } from './validation'
import { Buffer } from 'node:buffer'
import { Readable } from 'node:stream'
import { isMediaTypeAccepted, isStream, matchesIfNoneMatch } from './negotiation'
import { isNonEmptyString } from './validation'

export const processedReplies = new WeakSet<FastifyReply>()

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

export function resolveFallbackPayload(reply: FastifyReply, payload: unknown, isHead: boolean): unknown {
  return isHead
    ? toHeadPayload(reply, payload)
    : payload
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

export function sendNotModified(reply: FastifyReply, etag: string, isHead: boolean): string | Readable {
  reply.code(304)
  reply.header('ETag', etag)
  reply.removeHeader('Content-Length')
  reply.removeHeader('accept-ranges')
  processedReplies.add(reply)
  return isHead
    ? Readable.from([])
    : ''
}

interface EncodedReplyInput {
  request: FastifyRequest<ImageTransformRequest>
  reply: FastifyReply
  output: Buffer
  format: CompressionConfig
  quality: number | undefined
  inputLength: number
  derivedEtag: string | undefined
  isHead: boolean
}

function sendEncodedReply(input: EncodedReplyInput): Buffer | Readable {
  const { request, reply, output, format, quality, inputLength, derivedEtag, isHead } = input
  const inputType = String(reply.getHeader('Content-Type') ?? '')
  const reductionPct = inputLength > 0
    ? Math.round((1 - output.length / inputLength) * 100)
    : 0
  request.log.info(
    {
      inputType,
      outputType: format.contentType,
      quality,
      reductionPct,
    },
    'image transformed',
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

export interface RespondInput {
  request: FastifyRequest<ImageTransformRequest>
  reply: FastifyReply
  inputBuffer: Buffer
  result: CoalescedPipelineResult
  accept: string
  params: NormalizedTransformParams
  aiModel: string | undefined
  isHead: boolean
}

/**
 * Emits the HTTP response for a completed pipeline result, handling bypass/no-format
 * fallbacks, size-regression fallback, 304 Not Modified, and encoded output headers.
 */
export function respond(input: RespondInput): unknown {
  const { request, reply, inputBuffer, result, accept, params, aiModel, isHead } = input

  if (result.status === 'bypass') {
    return resolveFallbackPayload(reply, inputBuffer, isHead)
  }

  if (result.status === 'no-format') {
    const inputType = String(reply.getHeader('Content-Type') ?? '')
    request.log.warn(`No adequate format for image of type "${inputType}" was found.`)
    return resolveFallbackPayload(reply, inputBuffer, isHead)
  }

  const { output, format, quality, derivedEtag, metadataFormat, oriented = false } = result
  if (
    output.length >= inputBuffer.length
    && !hasTransformations(request, params, aiModel, oriented)
    && isOriginalFormatAccepted(accept, reply, metadataFormat)
  ) {
    return resolveFallbackPayload(reply, inputBuffer, isHead)
  }

  if (derivedEtag !== undefined && matchesIfNoneMatch(request.headers['if-none-match'], derivedEtag)) {
    return sendNotModified(reply, derivedEtag, isHead)
  }

  return sendEncodedReply({
    request,
    reply,
    output,
    format,
    quality,
    inputLength: inputBuffer.length,
    derivedEtag,
    isHead,
  })
}
