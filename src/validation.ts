import type { ImageTransformQuerystring } from './types'

export const MAX_DIMENSION = 4096

const VALID_FIT_VALUES = new Set<NonNullable<ImageTransformQuerystring['fit']>>([
  'cover',
  'contain',
  'fill',
  'inside',
  'outside',
])

const VALID_POSITION_VALUES = new Set<string>([
  'top',
  'right top',
  'right',
  'right bottom',
  'bottom',
  'left bottom',
  'left',
  'left top',
  'north',
  'northeast',
  'east',
  'southeast',
  'south',
  'southwest',
  'west',
  'northwest',
  'center',
  'centre',
  'entropy',
  'attention',
])

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
// Legacy comma-separated rgb()/rgba() (matching numeric or percentage channels)
// and hsl()/hsla() with optional 0..1 alpha values.
const RGB_NUM_RE = String.raw`(?:255(?:\.0+)?|(?:25[0-4]|2[0-4]\d|[01]?\d{1,2})(?:\.\d+)?)`
const HUE_RE = String.raw`(?:360(?:\.0+)?|(?:3[0-5]\d|[12]\d{2}|\d{1,2})(?:\.\d+)?)`
const PCT_RE = String.raw`(?:100(?:\.0+)?|\d{1,2}(?:\.\d+)?)%`
const ALPHA_RE = String.raw`(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)`
const FUNC_COLOR_RE = new RegExp(
  `^(?:rgba?\\(\\s*(?:${RGB_NUM_RE}\\s*,\\s*${RGB_NUM_RE}\\s*,\\s*${RGB_NUM_RE}|${PCT_RE}\\s*,\\s*${PCT_RE}\\s*,\\s*${PCT_RE})(?:\\s*,\\s*${ALPHA_RE})?\\s*\\)|hsla?\\(\\s*${HUE_RE}\\s*,\\s*${PCT_RE}\\s*,\\s*${PCT_RE}(?:\\s*,\\s*${ALPHA_RE})?\\s*\\))$`,
  'i',
)

const NAMED_COLORS = new Set<string>([
  'transparent',
  'black',
  'white',
  'red',
  'green',
  'blue',
  'yellow',
  'cyan',
  'magenta',
  'gray',
  'grey',
  'silver',
  'maroon',
  'olive',
  'lime',
  'aqua',
  'teal',
  'navy',
  'fuchsia',
  'purple',
  'orange',
  'pink',
  'brown',
])

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export function parseTrim(value?: unknown): boolean {
  if (typeof value !== 'string') {
    return false
  }
  const normalized = value.trim().toLowerCase()
  return normalized === '' || normalized === 'true' || normalized === '1'
}

export function parseDimension(
  value?: string,
  maxDimension = MAX_DIMENSION,
  allowedDimensions?: number[],
): number | null {
  if (!isNonEmptyString(value) || !/^\d+$/.test(value)) {
    return null
  }
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > maxDimension) {
    return null
  }
  if (allowedDimensions !== undefined && !allowedDimensions.includes(parsed)) {
    return null
  }
  return parsed
}

export function parseRotation(value?: string): number | undefined {
  if (!isNonEmptyString(value) || !/^-?\d+$/.test(value)) {
    return undefined
  }
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed) || parsed < -360 || parsed > 360) {
    return undefined
  }
  return parsed
}

export function parseFit(value?: string): NonNullable<ImageTransformQuerystring['fit']> {
  if (isNonEmptyString(value) && VALID_FIT_VALUES.has(value as NonNullable<ImageTransformQuerystring['fit']>)) {
    return value as NonNullable<ImageTransformQuerystring['fit']>
  }
  return 'cover'
}

export function parsePosition(value?: string): string {
  if (!isNonEmptyString(value)) {
    return 'centre'
  }
  if (VALID_POSITION_VALUES.has(value)) {
    return value
  }
  return 'centre'
}

export function parseBackground(value?: string): string | undefined {
  if (!isNonEmptyString(value)) {
    return undefined
  }
  const trimmed = value.trim()
  if (HEX_COLOR_RE.test(trimmed) || FUNC_COLOR_RE.test(trimmed) || NAMED_COLORS.has(trimmed.toLowerCase())) {
    return trimmed
  }
  return undefined
}

function isTransparentHex(normalized: string): boolean {
  if (normalized.length === 5) {
    return normalized[4] !== 'f'
  }
  if (normalized.length === 9) {
    return normalized.slice(7, 9) !== 'ff'
  }
  return false
}

function isTransparentFunctionalColor(normalized: string): boolean {
  const openParen = normalized.indexOf('(')
  const closeParen = normalized.lastIndexOf(')')
  if (openParen === -1 || closeParen === -1) {
    return false
  }
  const parts = normalized.slice(openParen + 1, closeParen).split(',')
  return parts.length === 4 && !/^1(?:\.0+)?$/.test(parts[3].trim())
}

/**
 * Returns `true` if a validated CSS background color string has an alpha channel < 1
 * (e.g. `'transparent'`, `#0000`, `#00000000`, `rgba(..., 0)`, `hsla(..., 0.5)`).
 */
export function isTransparentBackground(background?: string): boolean {
  if (!isNonEmptyString(background)) {
    return false
  }
  const normalized = background.trim().toLowerCase()
  if (normalized === 'transparent') {
    return true
  }
  if (normalized.startsWith('#')) {
    return isTransparentHex(normalized)
  }
  if (normalized.startsWith('rgb') || normalized.startsWith('hsl')) {
    return isTransparentFunctionalColor(normalized)
  }
  return false
}

export function parseQuality(
  value: unknown,
  qualityMap: Record<string, number>,
  fallback: string | number,
): number | undefined {
  if (isNonEmptyString(value) && Object.hasOwn(qualityMap, value)) {
    return qualityMap[value]
  }
  const fallbackKey = String(fallback)
  if (Object.hasOwn(qualityMap, fallbackKey)) {
    return qualityMap[fallbackKey]
  }
  return undefined
}

export interface NormalizedTransformParams {
  width: number | null
  height: number | null
  fit?: NonNullable<ImageTransformQuerystring['fit']>
  position?: string
  background: string | undefined
  rotation: number | undefined
  trim: boolean
}

export function normalizeTransformParams(
  query: ImageTransformQuerystring,
  maxDimension?: number,
  allowedDimensions?: number[],
): NormalizedTransformParams {
  const rawWidth = query.width ?? query.w
  const rawHeight = query.height ?? query.h
  const parsedWidth = parseDimension(rawWidth, maxDimension, allowedDimensions)
  const parsedHeight = parseDimension(rawHeight, maxDimension, allowedDimensions)
  const hasInvalidDimension
    = (isNonEmptyString(rawWidth) && parsedWidth === null)
      || (isNonEmptyString(rawHeight) && parsedHeight === null)
  const width = hasInvalidDimension ? null : parsedWidth
  const height = hasInvalidDimension ? null : parsedHeight
  const hasResize = width !== null || height !== null

  return {
    width,
    height,
    fit: hasResize
      ? parseFit(query.fit ?? query.f)
      : undefined,
    position: hasResize
      ? parsePosition(query.position ?? query.p)
      : undefined,
    background: parseBackground(query.background ?? query.b),
    rotation: parseRotation(query.rotation ?? query.r),
    trim: parseTrim(query.trim ?? query.t),
  }
}

export function matchesUrlPattern(pattern: RegExp, urlPath: string = '/'): boolean {
  pattern.lastIndex = 0
  return pattern.test(urlPath)
}

/** Backwards-compatible alias for `matchesUrlPattern`. */
export const guard = matchesUrlPattern
