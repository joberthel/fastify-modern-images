import type { FastifyRequest } from 'fastify'
import type { Buffer } from 'node:buffer'
import type { CoalescedPipelineResult } from './coalescing'
import type { ConcurrencyLimiter } from './providers/rembg'
import type { CompressionConfig, ImageTransformRequest, ResolvedFastifyModernImagesOptions } from './types'
import type { NormalizedTransformParams } from './validation'
import sharp from 'sharp'
import { computeDerivedEtag, getBestFormat } from './negotiation'
import { removeBackground } from './providers/rembg'
import { isNonEmptyString, isTransparentBackground, parseQuality } from './validation'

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

export interface TransformInput {
  inputBuffer: Buffer
  request: FastifyRequest<ImageTransformRequest>
  options: ResolvedFastifyModernImagesOptions
  compressionList: CompressionConfig[]
  accept: string
  params: NormalizedTransformParams
  aiModel: string | undefined
  upstreamEtag: unknown
  rembgLimiter?: ConcurrencyLimiter
  sharpLimiter?: ConcurrencyLimiter
  signal: AbortSignal
}

/**
 * Executes optional `rembg` background removal and the `sharp` transformation/encoding
 * pipeline, returning a typed result for response emission.
 */
export async function transform(input: TransformInput): Promise<CoalescedPipelineResult> {
  const { inputBuffer, request, options, compressionList, accept, params, aiModel, upstreamEtag, rembgLimiter, sharpLimiter, signal } = input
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

    return {
      status: 'ok',
      output,
      format,
      quality,
      derivedEtag,
      metadataFormat: metadata.format,
      oriented: metadata.orientation !== undefined && metadata.orientation > 1,
    }
  })
}
