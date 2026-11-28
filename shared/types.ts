/**
 * Shared domain types for Aperture.
 *
 * These types are used by both the browser client and the Node server, so they
 * must stay free of any runtime-specific imports. The server runs this code
 * through Node's built-in type stripping, which means `enum`, `namespace` and
 * parameter properties are off-limits. Plain unions and `import type` only.
 */

export type ShapeKind = 'rect' | 'ellipse' | 'text'

/** Every mutable property of a shape. Each one is an independent LWW register. */
export type ShapeProps = {
  x: number
  y: number
  w: number
  h: number
  fill: string
  stroke: string
  strokeWidth: number
  radius: number
  opacity: number
  text: string
  fontSize: number
  /** Fractional index that defines paint order (lexicographic, low to high). */
  z: string
}

export type ShapePropKey = keyof ShapeProps

/** A Lamport timestamp with a replica id as the deterministic tie-breaker. */
export type Version = { c: number; r: string }

/**
 * A shape in the document. `v` holds the version of the last write for each
 * property, which is what makes merges commutative. `deleted` is a tombstone;
 * keeping it (instead of dropping the record) prevents a stale replica from
 * resurrecting a shape.
 */
export type ShapeRecord = {
  id: string
  kind: ShapeKind
  props: ShapeProps
  v: Partial<Record<ShapePropKey | 'kind', Version>>
  deleted?: Version
}

export type DocState = {
  shapes: Record<string, ShapeRecord>
}

/** Base fields carried by every operation. */
export type OpBase = {
  id: string
  doc: string
  replica: string
  clock: number
}

/**
 * A create op is also used to restore a deleted shape (undo). All properties
 * are stamped with the op's version.
 */
export type CreateOp = OpBase & {
  type: 'create'
  shapeId: string
  kind: ShapeKind
  props: ShapeProps
}

export type UpdateOp = OpBase & {
  type: 'update'
  shapeId: string
  patch: Partial<ShapeProps>
}

export type DeleteOp = OpBase & {
  type: 'delete'
  shapeId: string
}

export type Op = CreateOp | UpdateOp | DeleteOp

/** A draft op before the client stamps id/doc/replica/clock onto it. */
export type OpDraft =
  | { type: 'create'; shapeId: string; kind: ShapeKind; props: ShapeProps }
  | { type: 'update'; shapeId: string; patch: Partial<ShapeProps> }
  | { type: 'delete'; shapeId: string }

export type DocMeta = {
  id: string
  name: string
  createdAt: number
  updatedAt: number
}

export type Cursor = { x: number; y: number }

export type Peer = {
  replica: string
  name: string
  color: string
  cursor: Cursor | null
  selection: string[]
  lastSeen: number
}

export type InitMessage = {
  type: 'init'
  doc: DocMeta
  state: DocState
  seq: number
  you: Peer
  peers: Peer[]
  serverTime: number
}

export type ServerMessage =
  | InitMessage
  | { type: 'op'; seq: number; op: Op }
  | { type: 'presence'; peer: Peer }
  | { type: 'leave'; replica: string }
  | { type: 'ack'; opIds: string[] }
  | { type: 'pong'; at: number }
  | { type: 'error'; message: string; fatal?: boolean }

export type ClientMessage =
  | { type: 'op'; op: Op }
  | {
      type: 'presence'
      cursor: Cursor | null
      selection: string[]
      name: string
    }
  | { type: 'ping'; at: number }

export type ConnectionStatus = 'connecting' | 'online' | 'offline'

export type Tool = 'select' | 'hand' | 'rect' | 'ellipse' | 'text'

export type Camera = { x: number; y: number; scale: number }

export type Point = { x: number; y: number }
