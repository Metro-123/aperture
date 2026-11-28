/**
 * The Aperture CRDT.
 *
 * Model
 * -----
 * A document is a map of shape id -> ShapeRecord. Every property of a shape
 * (position, size, fill, z-order, ...) is a last-writer-wins register keyed by
 * a Lamport version `{ c, r }`. `c` is the Lamport counter and `r` is the
 * replica id, used only to break ties deterministically.
 *
 * Why this works
 * --------------
 * Applying an op never depends on the order ops arrive in: for each property
 * we keep the greatest version we have seen. Since `(c, r)` is a total order,
 * every replica converges to the same value regardless of delivery order.
 * Creation is just a write of every property at once; deletion is a tombstone
 * register that wins over older creates but loses to newer restores (undo).
 *
 * The reducer is immutable: it returns the same reference when an op is stale
 * and clones only the touched shape otherwise. That matters for React's
 * `useSyncExternalStore` and for cheap snapshotting.
 */

import type {
  CreateOp,
  DocState,
  Op,
  ShapeKind,
  ShapePropKey,
  ShapeProps,
  ShapeRecord,
  Version,
} from './types.ts'
import { compareZ } from './order.ts'

export const SHAPE_PROP_KEYS: ShapePropKey[] = [
  'x',
  'y',
  'w',
  'h',
  'fill',
  'stroke',
  'strokeWidth',
  'radius',
  'opacity',
  'text',
  'fontSize',
  'z',
]

export const SHAPE_KINDS: ShapeKind[] = ['rect', 'ellipse', 'text']

export const DEFAULT_PROPS: ShapeProps = {
  x: 0,
  y: 0,
  w: 160,
  h: 120,
  fill: '#7C9CFF',
  stroke: 'transparent',
  strokeWidth: 0,
  radius: 12,
  opacity: 1,
  text: '',
  fontSize: 24,
  z: 'V',
}

export function emptyState(): DocState {
  return { shapes: {} }
}

/** Total order on versions: Lamport counter, then replica id. */
export function cmpVersion(a: Version | undefined, b: Version): number {
  if (!a) return -1
  if (a.c !== b.c) return a.c - b.c
  if (a.r === b.r) return 0
  return a.r < b.r ? -1 : 1
}

export function isNewer(prev: Version | undefined, next: Version): boolean {
  return cmpVersion(prev, next) < 0
}

export function versionOf(op: Op): Version {
  return { c: op.clock, r: op.replica }
}

export function cloneShape(shape: ShapeRecord): ShapeRecord {
  return {
    id: shape.id,
    kind: shape.kind,
    props: { ...shape.props },
    v: { ...shape.v },
    ...(shape.deleted ? { deleted: { ...shape.deleted } } : {}),
  }
}

export function createRecord(op: CreateOp): ShapeRecord {
  const ver = versionOf(op)
  const v: ShapeRecord['v'] = { kind: ver }
  for (const key of SHAPE_PROP_KEYS) v[key] = ver
  return {
    id: op.shapeId,
    kind: op.kind,
    props: { ...op.props },
    v,
  }
}

/**
 * Apply one op. Returns `state` itself when the op is a no-op, otherwise a
 * new state object with exactly one shape replaced.
 */
export function applyOp(state: DocState, op: Op): DocState {
  const prev = state.shapes[op.shapeId]
  const ver = versionOf(op)

  if (op.type === 'create') {
    if (!prev) {
      const next = createRecord(op)
      return { shapes: { ...state.shapes, [next.id]: next } }
    }

    // A newer tombstone means this create is stale (e.g. an old offline op).
    if (prev.deleted && cmpVersion(prev.deleted, ver) >= 0) return state

    const next = cloneShape(prev)
    let changed = false

    if (isNewer(prev.v.kind, ver)) {
      next.kind = op.kind
      next.v.kind = ver
      changed = true
    }

    for (const key of SHAPE_PROP_KEYS) {
      if (isNewer(prev.v[key], ver)) {
        ;(next.props as unknown as Record<string, string | number>)[key] = op.props[key]
        next.v[key] = ver
        changed = true
      }
    }

    if (prev.deleted) {
      delete next.deleted
      changed = true
    }

    if (!changed) return state
    return { shapes: { ...state.shapes, [next.id]: next } }
  }

  if (op.type === 'update') {
    // Updates never resurrect a tombstoned shape; only a create can.
    if (!prev || prev.deleted) return state

    const next = cloneShape(prev)
    let changed = false
    for (const key of Object.keys(op.patch) as ShapePropKey[]) {
      if (!(key in next.props)) continue
      if (isNewer(prev.v[key], ver)) {
        ;(next.props as unknown as Record<string, string | number>)[key] = op.patch[key] as
          | string
          | number
        next.v[key] = ver
        changed = true
      }
    }
    if (!changed) return state
    return { shapes: { ...state.shapes, [next.id]: next } }
  }

  // delete
  if (!prev) return state
  // A delete only wins if it is newer than the shape's latest create/restore.
  // Otherwise a concurrent delete that was generated before an undo would
  // tombstone the restored shape when it arrives late.
  if (prev.v.kind && cmpVersion(prev.v.kind, ver) >= 0) return state
  if (prev.deleted && cmpVersion(prev.deleted, ver) >= 0) return state
  const next = cloneShape(prev)
  next.deleted = ver
  return { shapes: { ...state.shapes, [next.id]: next } }
}

export function applyOps(state: DocState, ops: Iterable<Op>): DocState {
  let next = state
  for (const op of ops) next = applyOp(next, op)
  return next
}

/** Visible shapes, sorted back-to-front. */
export function liveShapes(state: DocState): ShapeRecord[] {
  const out: ShapeRecord[] = []
  for (const shape of Object.values(state.shapes)) {
    if (!shape.deleted) out.push(shape)
  }
  out.sort((a, b) => compareZ(a, b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return out
}

export function isLive(state: DocState, id: string): boolean {
  const shape = state.shapes[id]
  return !!shape && !shape.deleted
}

/** Highest Lamport clock observed anywhere in the document. */
export function maxClock(state: DocState): number {
  let max = 0
  for (const shape of Object.values(state.shapes)) {
    for (const ver of Object.values(shape.v)) {
      if (ver && ver.c > max) max = ver.c
    }
    if (shape.deleted && shape.deleted.c > max) max = shape.deleted.c
  }
  return max
}

/** Drop old tombstones. Not used by the live slice; kept for the compaction path. */
export function collectTombstones(state: DocState): string[] {
  const ids: string[] = []
  for (const [id, shape] of Object.entries(state.shapes)) {
    if (shape.deleted) ids.push(id)
  }
  return ids
}
