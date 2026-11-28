import type { Op, ShapeKind, ShapeProps, ShapePropKey } from './types.ts'
import { SHAPE_KINDS, SHAPE_PROP_KEYS, DEFAULT_PROPS } from './crdt.ts'
import { isValidZ } from './order.ts'

const MAX_COORD = 10_000_000
const MAX_TEXT = 20_000
const MAX_NAME = 48

const COLOR_RE = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

export function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

export function clampNumber(v: unknown, min: number, max: number, fallback: number): number {
  if (!isFiniteNumber(v)) return fallback
  return Math.min(max, Math.max(min, v))
}

export function isColor(v: unknown): v is string {
  return typeof v === 'string' && (v === 'transparent' || v === 'none' || COLOR_RE.test(v))
}

export function cleanColor(v: unknown, fallback: string): string {
  return isColor(v) ? v : fallback
}

export function cleanText(v: unknown): string {
  if (typeof v !== 'string') return ''
  // Strip control chars except newline and tab, then cap length.
  return v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, MAX_TEXT)
}

export function safeId(v: unknown): v is string {
  return typeof v === 'string' && SAFE_ID_RE.test(v)
}

export function sanitizeName(v: unknown): string {
  const raw = typeof v === 'string' ? v : ''
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME)
  return cleaned.length > 0 ? cleaned : 'Anonymous'
}

export type PresencePayload = {
  cursor: { x: number; y: number } | null
  selection: string[]
  name: string
}

export function sanitizePresence(raw: unknown): PresencePayload | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  let cursor: { x: number; y: number } | null = null
  if (r.cursor && typeof r.cursor === 'object') {
    const c = r.cursor as Record<string, unknown>
    if (isFiniteNumber(c.x) && isFiniteNumber(c.y)) {
      cursor = {
        x: Math.min(MAX_COORD, Math.max(-MAX_COORD, c.x)),
        y: Math.min(MAX_COORD, Math.max(-MAX_COORD, c.y)),
      }
    }
  }
  const selection: string[] = []
  if (Array.isArray(r.selection)) {
    for (const id of r.selection.slice(0, 200)) {
      if (safeId(id)) selection.push(id)
    }
  }
  return { cursor, selection, name: sanitizeName(r.name) }
}

function sanitizeProps(raw: unknown, fallback: ShapeProps): ShapeProps {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const props: ShapeProps = { ...fallback }

  props.x = clampNumber(r.x, -MAX_COORD, MAX_COORD, fallback.x)
  props.y = clampNumber(r.y, -MAX_COORD, MAX_COORD, fallback.y)
  props.w = clampNumber(r.w, -MAX_COORD, MAX_COORD, fallback.w)
  props.h = clampNumber(r.h, -MAX_COORD, MAX_COORD, fallback.h)
  props.fill = cleanColor(r.fill, fallback.fill)
  props.stroke = cleanColor(r.stroke, fallback.stroke)
  props.strokeWidth = clampNumber(r.strokeWidth, 0, 200, fallback.strokeWidth)
  props.radius = clampNumber(r.radius, 0, MAX_COORD, fallback.radius)
  props.opacity = clampNumber(r.opacity, 0, 1, fallback.opacity)
  props.text = cleanText(r.text)
  props.fontSize = clampNumber(r.fontSize, 1, 512, fallback.fontSize)
  props.z = isValidZ(r.z) ? r.z : fallback.z
  return props
}

function sanitizePatch(raw: unknown): Partial<ShapeProps> | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const patch: Partial<ShapeProps> = {}
  let count = 0

  for (const key of SHAPE_PROP_KEYS) {
    if (!(key in r)) continue
    const value = r[key]
    switch (key) {
      case 'x':
      case 'y':
      case 'w':
      case 'h':
        if (isFiniteNumber(value)) {
          patch[key] = Math.min(MAX_COORD, Math.max(-MAX_COORD, value))
          count++
        }
        break
      case 'fill':
      case 'stroke':
        if (isColor(value)) {
          patch[key] = value
          count++
        }
        break
      case 'strokeWidth':
        if (isFiniteNumber(value)) {
          patch[key] = Math.min(200, Math.max(0, value))
          count++
        }
        break
      case 'radius':
        if (isFiniteNumber(value)) {
          patch[key] = Math.min(MAX_COORD, Math.max(0, value))
          count++
        }
        break
      case 'opacity':
        if (isFiniteNumber(value)) {
          patch[key] = Math.min(1, Math.max(0, value))
          count++
        }
        break
      case 'text':
        if (typeof value === 'string') {
          patch.text = cleanText(value)
          count++
        }
        break
      case 'fontSize':
        if (isFiniteNumber(value)) {
          patch.fontSize = Math.min(512, Math.max(1, value))
          count++
        }
        break
      case 'z':
        if (isValidZ(value)) {
          patch.z = value
          count++
        }
        break
    }
  }

  return count > 0 ? patch : null
}

/**
 * Validate and normalize an untrusted op. Returns null when the op is
 * malformed, too large, or tries to act as another replica/doc.
 */
export function sanitizeOp(raw: unknown, docId: string, replica: string): Op | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (!safeId(r.id)) return null
  if (r.doc !== docId) return null
  if (r.replica !== replica) return null
  if (!isFiniteNumber(r.clock) || !Number.isInteger(r.clock) || r.clock < 0) return null
  if (r.clock > Number.MAX_SAFE_INTEGER) return null

  const base = { id: r.id, doc: docId, replica, clock: r.clock }
  const type = r.type

  if (type === 'create') {
    if (!safeId(r.shapeId)) return null
    if (!SHAPE_KINDS.includes(r.kind as ShapeKind)) return null
    const props = sanitizeProps(r.props, {
      ...DEFAULT_PROPS,
      x: 0,
      y: 0,
      w: 160,
      h: 120,
    })
    return {
      ...base,
      type: 'create',
      shapeId: r.shapeId,
      kind: r.kind as ShapeKind,
      props,
    }
  }

  if (type === 'update') {
    if (!safeId(r.shapeId)) return null
    const patch = sanitizePatch(r.patch)
    if (!patch) return null
    return { ...base, type: 'update', shapeId: r.shapeId, patch }
  }

  if (type === 'delete') {
    if (!safeId(r.shapeId)) return null
    return { ...base, type: 'delete', shapeId: r.shapeId }
  }

  return null
}

/** Narrow an arbitrary parsed message, for logging. */
export function describeMessage(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return 'invalid'
  const type = (raw as Record<string, unknown>).type
  return typeof type === 'string' ? type : 'unknown'
}
