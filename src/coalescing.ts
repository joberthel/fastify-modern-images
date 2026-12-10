import type { FastifyRequest } from 'fastify'
import type { Buffer } from 'node:buffer'
import type { CompressionConfig, ImageTransformRequest } from './types'
import type { NormalizedTransformParams } from './validation'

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

export interface CoalescingKeyInput {
  request: FastifyRequest<ImageTransformRequest>
  inputLength: number
  upstreamEtag: unknown
  compressionList: CompressionConfig[]
  accept: string
  params: NormalizedTransformParams
  aiModel: string | undefined
}

export function buildCoalescingKey(input: CoalescingKeyInput): { key: string, hasUpstreamEtag: boolean } {
  const { request, inputLength, upstreamEtag, compressionList, accept, params, aiModel } = input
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

interface AcquiredEntry {
  slotKey: string
  promise: Promise<CoalescedPipelineResult>
  state: InFlightState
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

function acquireTaggedEntry(
  baseKey: string,
  inFlight: Map<string, Promise<CoalescedPipelineResult>>,
  runTransformAndEncode: (signal: AbortSignal) => Promise<CoalescedPipelineResult>,
): AcquiredEntry {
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

function acquireBucketEntry(
  baseKey: string,
  inFlight: Map<string, Promise<CoalescedPipelineResult>>,
  runTransformAndEncode: (signal: AbortSignal) => Promise<CoalescedPipelineResult>,
  inputBuffer: Buffer,
): AcquiredEntry {
  let buckets = inFlightBuckets.get(inFlight)
  if (!buckets) {
    buckets = new Map<string, InFlightBucketEntry[]>()
    inFlightBuckets.set(inFlight, buckets)
  }
  let entries = buckets.get(baseKey)
  const existing = entries?.find(entry => entry.inputBuffer.equals(inputBuffer))
  if (existing) {
    return existing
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

export interface CoalesceOptions {
  inFlight?: Map<string, Promise<CoalescedPipelineResult>>
  attachDisconnectListener: (onDisconnect: () => void) => () => void
  inputBuffer?: Buffer
}

async function runWithoutInFlight(
  runTransformAndEncode: (signal: AbortSignal) => Promise<CoalescedPipelineResult>,
  attachDisconnectListener: (onDisconnect: () => void) => () => void,
): Promise<CoalescedPipelineResult> {
  const controller = new AbortController()
  const detach = attachDisconnectListener(() => controller.abort())
  try {
    return await runTransformAndEncode(controller.signal)
  }
  finally {
    detach()
  }
}

export async function coalesceTransformAndEncode(
  key: string,
  runTransformAndEncode: (signal: AbortSignal) => Promise<CoalescedPipelineResult>,
  { inFlight, attachDisconnectListener, inputBuffer }: CoalesceOptions,
): Promise<CoalescedPipelineResult> {
  if (!inFlight) {
    return runWithoutInFlight(runTransformAndEncode, attachDisconnectListener)
  }

  const { slotKey, promise, state } = inputBuffer === undefined
    ? acquireTaggedEntry(key, inFlight, runTransformAndEncode)
    : acquireBucketEntry(key, inFlight, runTransformAndEncode, inputBuffer)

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
      state.activeWaiters -= 1
    }
    if (inFlight.get(slotKey) === promise) {
      inFlight.delete(slotKey)
      removeBucketEntry(inFlight, key, slotKey)
    }
  }
}
