import { useCallback, useRef, useSyncExternalStore } from 'react'
import type {
  Camera,
  ConnectionStatus,
  DocMeta,
  DocState,
  InitMessage,
  Op,
  OpDraft,
  Peer,
  Point,
  ShapeKind,
  ShapePropKey,
  ShapeProps,
  ShapeRecord,
  Tool,
} from '../../../shared/types.ts'
import {
  applyOp,
  cloneShape,
  DEFAULT_PROPS,
  liveShapes,
  maxClock,
} from '../../../shared/crdt.ts'
import { boundsOf } from '../../../shared/geometry.ts'
import { colorForReplica, INK, randomId, readableName, replicaId, SHAPE_PALETTE } from '../../../shared/ids.ts'
import { firstKey, keyAfter, keyBetween } from '../../../shared/order.ts'
import { Connection } from '../net/connection.ts'
import {
  writeCachedDocs,
  writeCachedOutbox,
  writeCachedSnapshot,
} from './persistence.ts'
import type { CachedDocument } from './persistence.ts'

const NAME_KEY = 'aperture:name'
const REPLICA_KEY = 'aperture:replica'
const CAMERA_PREFIX = 'aperture:camera:'
const HISTORY_LIMIT = 100
const MIN_SCALE = 0.05
const MAX_SCALE = 8

export type Viewport = { w: number; h: number }

export type AppState = {
  replica: string
  name: string
  docId: string
  docName: string
  docs: DocMeta[]
  state: DocState
  seq: number
  clock: number
  peers: Record<string, Peer>
  connection: ConnectionStatus
  connectionNote: string
  tool: Tool
  selected: string[]
  camera: Camera
  viewport: Viewport
  editingTextId: string | null
  spaceDown: boolean
  undoDepth: number
  redoDepth: number
  toast: { id: number; text: string } | null
  pendingCount: number
  lastSyncedAt: number | null
  docsOpen: boolean
  booted: boolean
  fatal: string | null
}

type UpdatePrimitive = {
  kind: 'update'
  shapeId: string
  before: Partial<ShapeProps>
  after: Partial<ShapeProps>
}
type CreatePrimitive = { kind: 'create'; shape: ShapeRecord }
type DeletePrimitive = { kind: 'delete'; shape: ShapeRecord }
type Primitive = UpdatePrimitive | CreatePrimitive | DeletePrimitive
type HistoryEntry = { label: string; primitives: Primitive[] }

function readName(): string {
  try {
    const stored = localStorage.getItem(NAME_KEY)
    if (stored && stored.trim()) return stored.trim().slice(0, 48)
  } catch {
    // storage can be unavailable in private contexts
  }
  const generated = readableName()
  try {
    localStorage.setItem(NAME_KEY, generated)
  } catch {
    // ignore
  }
  return generated
}

function readReplica(): string {
  try {
    const stored = sessionStorage.getItem(REPLICA_KEY)
    if (stored && /^[A-Za-z0-9_-]{6,64}$/.test(stored)) return stored
  } catch {
    // ignore
  }
  const created = replicaId()
  try {
    sessionStorage.setItem(REPLICA_KEY, created)
  } catch {
    // ignore
  }
  return created
}

function readCamera(docId: string): Camera | null {
  try {
    const raw = localStorage.getItem(CAMERA_PREFIX + docId)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Camera
    if (
      typeof parsed.x === 'number' &&
      typeof parsed.y === 'number' &&
      typeof parsed.scale === 'number' &&
      Number.isFinite(parsed.x) &&
      Number.isFinite(parsed.y) &&
      parsed.scale >= MIN_SCALE &&
      parsed.scale <= MAX_SCALE
    ) {
      return parsed
    }
  } catch {
    // ignore
  }
  return null
}

function pick<K extends ShapePropKey>(props: ShapeProps, keys: K[]): Pick<ShapeProps, K> {
  const out = {} as Pick<ShapeProps, K>
  for (const key of keys) out[key] = props[key]
  return out
}

function unique(ids: string[]): string[] {
  return Array.from(new Set(ids))
}

function sameProps(a: Partial<ShapeProps>, b: Partial<ShapeProps>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    if (a[key as ShapePropKey] !== b[key as ShapePropKey]) return false
  }
  return true
}

class ApertureStore {
  private state: AppState
  private listeners = new Set<() => void>()
  private connection: Connection | null = null
  private pending = new Map<string, Op>()
  private applied = new Set<string>()
  private undoStack: HistoryEntry[] = []
  private redoStack: HistoryEntry[] = []
  private recording = true
  private started = false
  private hasFit = false
  private cursorWorld: Point | null = null
  private lastPresenceAt = 0
  private textBaseline: { id: string; props: ShapeProps; isNew: boolean } | null = null
  private clipboard: ShapeRecord[] = []
  private cameraTimer: number | null = null
  private peerTimer: number | null = null
  private persistTimer: number | null = null
  private liveTimer: number | null = null
  private liveOps = new Map<string, Op>()
  private lastPersistedState: DocState | null = null
  private lastPersistedSeq = -1
  private lastPersistedDocs: DocMeta[] | null = null
  private toastCounter = 0
  private replica: string
  private name: string

  constructor() {
    this.replica = readReplica()
    this.name = readName()
    this.state = {
      replica: this.replica,
      name: this.name,
      docId: '',
      docName: 'Untitled canvas',
      docs: [],
      state: { shapes: {} },
      seq: 0,
      clock: 0,
      peers: {},
      connection: 'connecting',
      connectionNote: 'Connecting…',
      tool: 'select',
      selected: [],
      camera: { x: 0, y: 0, scale: 1 },
      viewport: { w: 0, h: 0 },
      editingTextId: null,
      spaceDown: false,
      undoDepth: 0,
      redoDepth: 0,
      toast: null,
      pendingCount: 0,
      lastSyncedAt: null,
      docsOpen: false,
      booted: false,
      fatal: null,
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get = (): AppState => this.state

  private emit(): void {
    for (const listener of this.listeners) listener()
    this.schedulePersist()
  }

  private set(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch }
    this.emit()
  }

  // ------------------------------------------------------------ persistence

  private schedulePersist(): void {
    if (!this.started || !this.state.docId) return
    if (this.persistTimer !== null) window.clearTimeout(this.persistTimer)
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null
      this.persistNow()
    }, 350)
  }

  private persistNow(): void {
    const { docId, state, seq, docs, docName } = this.state
    if (!docId) return
    const doc = docs.find((item) => item.id === docId) ?? {
      id: docId,
      name: docName,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    if (docs !== this.lastPersistedDocs) {
      this.lastPersistedDocs = docs
      writeCachedDocs(docs.length > 0 ? docs : [doc])
    }
    if (state !== this.lastPersistedState || seq !== this.lastPersistedSeq) {
      this.lastPersistedState = state
      this.lastPersistedSeq = seq
      writeCachedSnapshot(doc, state, seq)
      writeCachedOutbox(docId, Array.from(this.pending.values()))
    }
  }

  private persistOutbox(): void {
    if (!this.state.docId) return
    writeCachedOutbox(this.state.docId, Array.from(this.pending.values()))
  }

  // ---------------------------------------------------------------- lifecycle

  start(docId: string, docs: DocMeta[], cached: CachedDocument | null = null): void {
    if (this.started) return
    this.started = true

    const doc = docs.find((d) => d.id === docId) ?? (cached?.doc.id === docId ? cached.doc : null)
    const storedCamera = readCamera(docId)
    this.hasFit = !!storedCamera

    const cachedPending = cached?.pending.filter((op) => op.doc === docId) ?? []
    this.pending.clear()
    for (const op of cachedPending) this.pending.set(op.id, op)
    this.applied.clear()
    for (const op of cachedPending) this.applied.add(op.id)

    const cachedState = cached?.state ?? this.state.state
    let cachedClock = cached ? maxClock(cachedState) : 0
    for (const op of cachedPending) cachedClock = Math.max(cachedClock, op.clock)

    this.state = {
      ...this.state,
      docId,
      docName: doc?.name ?? this.state.docName,
      docs: docs.length > 0 ? docs : doc ? [doc] : [],
      camera: storedCamera ?? this.state.camera,
      state: cachedState,
      seq: cached?.seq ?? 0,
      clock: cachedClock,
      pendingCount: cachedPending.length,
      booted: !!cached,
      connectionNote: navigator.onLine ? 'Connecting…' : 'Offline · local copy',
      connection: navigator.onLine ? 'connecting' : 'offline',
    }

    this.connection = new Connection(docId, this.replica, {
      onStatus: (status, note) => this.handleStatus(status, note),
      onInit: (message) => this.handleInit(message),
      onOp: (seq, op) => this.handleRemoteOp(seq, op),
      onPresence: (peer) => this.handlePresence(peer),
      onLeave: (replica) => this.handleLeave(replica),
      onAck: (opIds) => this.handleAck(opIds),
      onError: (message, fatal) => this.handleError(message, fatal),
      getPending: () => Array.from(this.pending.values()),
      getPresence: () => ({
        cursor: this.cursorWorld,
        selection: this.state.selected,
        name: this.state.name,
      }),
    })
    this.connection.connect()

    this.peerTimer = window.setInterval(() => this.prunePeers(), 5000)
    window.addEventListener('beforeunload', this.handleUnload)
    document.addEventListener('visibilitychange', this.handleVisibility)
    this.emit()
  }

  private handleUnload = (): void => {
    this.flushLiveOps(false)
    this.saveCameraNow()
    this.persistNow()
    this.connection?.close()
  }

  private handleVisibility = (): void => {
    if (document.visibilityState !== 'hidden') return
    this.flushLiveOps(false)
    this.saveCameraNow()
    this.persistNow()
  }

  private handleStatus(status: ConnectionStatus, note: string): void {
    if (status !== 'online') this.flushLiveOps()
    if (this.state.connection === status && this.state.connectionNote === note) return
    this.set({ connection: status, connectionNote: note })
  }

  private handleInit(message: InitMessage): void {
    this.flushLiveOps(false)
    const pending = Array.from(this.pending.values()).sort((a, b) => a.clock - b.clock)
    let state = message.state
    for (const op of pending) state = applyOp(state, op)

    let clock = Math.max(this.state.clock, maxClock(state))
    for (const op of pending) clock = Math.max(clock, op.clock)

    const peers: Record<string, Peer> = {}
    for (const peer of message.peers) {
      peers[peer.replica] = { ...peer, lastSeen: Date.now() }
    }

    this.undoStack = []
    this.redoStack = []
    this.applied.clear()
    for (const op of pending) this.applied.add(op.id)

    const docs = this.state.docs.some((doc) => doc.id === message.doc.id)
      ? this.state.docs.map((doc) => (doc.id === message.doc.id ? message.doc : doc))
      : [message.doc, ...this.state.docs]

    this.state = {
      ...this.state,
      docId: message.doc.id,
      docName: message.doc.name,
      docs,
      state,
      seq: message.seq,
      clock,
      peers,
      connection: 'online',
      connectionNote: 'Live',
      booted: true,
      fatal: null,
      pendingCount: pending.length,
      selected: this.state.selected.filter((id) => {
        const shape = state.shapes[id]
        return !!shape && !shape.deleted
      }),
    }
    this.syncHistoryMeta()

    if (!this.hasFit) {
      if (this.state.viewport.w > 0) this.fitToContent()
      else if (liveShapes(state).length === 0) this.centerOrigin()
    }

    this.persistOutbox()
    this.emit()
    this.sendPresenceNow()
  }

  private handleRemoteOp(seq: number, op: Op): void {
    if (op.replica === this.replica) {
      this.pending.delete(op.id)
      this.applied.add(op.id)
      this.persistOutbox()
      this.state = {
        ...this.state,
        seq: Math.max(this.state.seq, seq),
        clock: Math.max(this.state.clock, op.clock),
        pendingCount: this.pending.size,
        lastSyncedAt: Date.now(),
      }
      this.emit()
      return
    }

    if (this.applied.has(op.id)) return
    this.applied.add(op.id)
    if (this.applied.size > 5000) {
      this.applied.clear()
      this.applied.add(op.id)
      for (const id of this.pending.keys()) this.applied.add(id)
    }

    const next = applyOp(this.state.state, op)
    const selected = this.state.selected.filter((id) => {
      const shape = next.shapes[id]
      return !!shape && !shape.deleted
    })
    const editingTextId =
      this.state.editingTextId && next.shapes[this.state.editingTextId] && !next.shapes[this.state.editingTextId].deleted
        ? this.state.editingTextId
        : null

    this.state = {
      ...this.state,
      state: next,
      seq: Math.max(this.state.seq, seq),
      clock: Math.max(this.state.clock, op.clock),
      selected,
      editingTextId,
      lastSyncedAt: Date.now(),
    }
    this.emit()
  }

  private handlePresence(peer: Peer): void {
    if (peer.replica === this.replica) return
    this.set({ peers: { ...this.state.peers, [peer.replica]: { ...peer, lastSeen: Date.now() } } })
  }

  private handleLeave(replica: string): void {
    if (!this.state.peers[replica]) return
    const peers = { ...this.state.peers }
    delete peers[replica]
    this.set({ peers })
  }

  private handleAck(opIds: string[]): void {
    let changed = false
    for (const id of opIds) {
      if (this.pending.delete(id)) changed = true
    }
    if (!changed) return
    this.persistOutbox()
    this.set({ pendingCount: this.pending.size, lastSyncedAt: Date.now() })
  }

  private handleError(message: string, fatal: boolean): void {
    this.toast(message)
    if (fatal) this.set({ fatal: message })
  }

  private prunePeers(): void {
    const now = Date.now()
    let changed = false
    const peers: Record<string, Peer> = {}
    for (const [id, peer] of Object.entries(this.state.peers)) {
      if (now - peer.lastSeen > 25_000) changed = true
      else peers[id] = peer
    }
    if (changed) this.set({ peers })
  }

  // ------------------------------------------------------------------- ops

  private makeOp(draft: OpDraft): Op {
    const clock = this.state.clock + 1
    this.state = { ...this.state, clock }
    return {
      id: randomId('op'),
      doc: this.state.docId,
      replica: this.state.replica,
      clock,
      ...draft,
    } as Op
  }

  private enqueue(op: Op): void {
    this.pending.set(op.id, op)
    this.state = { ...this.state, pendingCount: this.pending.size }
    this.persistOutbox()
    this.connection?.sendOp(op)
  }

  /**
   * Drag/resize/text ops are applied locally immediately but only the newest
   * op for each shape is put on the wire every ~45ms. The final op carries the
   * highest clock, so peers converge to the same result without processing a
   * pointermove-sized stream of writes.
   */
  private enqueueLive(op: Op): void {
    this.liveOps.set(op.shapeId, op)
    if (this.liveTimer !== null) return
    this.liveTimer = window.setTimeout(() => {
      this.liveTimer = null
      this.flushLiveOps()
    }, 45)
  }

  private flushLiveOps(notify = true): void {
    if (this.liveTimer !== null) {
      window.clearTimeout(this.liveTimer)
      this.liveTimer = null
    }
    if (this.liveOps.size === 0) return
    const ops = Array.from(this.liveOps.values())
    this.liveOps.clear()
    for (const op of ops) {
      this.pending.set(op.id, op)
      this.connection?.sendOp(op)
    }
    this.persistOutbox()
    if (notify) this.set({ pendingCount: this.pending.size })
    else this.state = { ...this.state, pendingCount: this.pending.size }
  }

  updateShapes(
    updates: Array<{ id: string; patch: Partial<ShapeProps> }>,
    options: { record?: boolean; label?: string; coalesce?: boolean } = {},
  ): void {
    const { record = true, label = 'Edit', coalesce = false } = options
    const primitives: UpdatePrimitive[] = []
    let state = this.state.state
    const ops: Op[] = []

    for (const update of updates) {
      const shape = state.shapes[update.id]
      if (!shape || shape.deleted) continue

      const keys = Object.keys(update.patch) as ShapePropKey[]
      const before: Partial<ShapeProps> = {}
      const after: Partial<ShapeProps> = {}
      for (const key of keys) {
        const value = update.patch[key]
        if (value === undefined) continue
        ;(before as Record<string, unknown>)[key] = shape.props[key]
        ;(after as Record<string, unknown>)[key] = value
      }
      if (Object.keys(after).length === 0) continue

      const op = this.makeOp({ type: 'update', shapeId: update.id, patch: after })
      ops.push(op)
      state = applyOp(state, op)
      primitives.push({ kind: 'update', shapeId: update.id, before, after })
    }

    if (ops.length === 0) return
    this.state = { ...this.state, state }
    for (const op of ops) {
      if (coalesce) this.enqueueLive(op)
      else this.enqueue(op)
    }
    if (record) this.recordHistory(label, primitives)
    this.emit()
    this.sendPresenceThrottled()
  }

  /** Capture the props of selected shapes for a drag/resize transaction. */
  captureSelectionProps(keys: ShapePropKey[]): Map<string, Partial<ShapeProps>> {
    const out = new Map<string, Partial<ShapeProps>>()
    for (const id of this.state.selected) {
      const shape = this.state.state.shapes[id]
      if (shape && !shape.deleted) out.set(id, pick(shape.props, keys))
    }
    return out
  }

  /** Commit a drag/resize as a single undoable history entry. */
  commitSelectionChange(
    before: Map<string, Partial<ShapeProps>>,
    label: string,
  ): void {
    this.flushLiveOps()
    const primitives: UpdatePrimitive[] = []
    for (const [id, previous] of before) {
      const shape = this.state.state.shapes[id]
      if (!shape || shape.deleted) continue
      const keys = Object.keys(previous) as ShapePropKey[]
      const after = pick(shape.props, keys)
      if (sameProps(previous, after)) continue
      primitives.push({ kind: 'update', shapeId: id, before: previous, after })
    }
    if (primitives.length === 0) return
    this.recordHistory(label, primitives)
    this.emit()
  }

  // --------------------------------------------------------------- creation

  private nextZ(): string {
    const live = liveShapes(this.state.state)
    return live.length === 0 ? firstKey() : keyAfter(live[live.length - 1].props.z)
  }

  createShape(
    kind: ShapeKind,
    rect: { x: number; y: number; w: number; h: number },
    options: { startEditing?: boolean; record?: boolean } = {},
  ): string {
    const id = randomId('shape')
    const count = Object.keys(this.state.state.shapes).length
    const isText = kind === 'text'
    const fill = isText ? INK : SHAPE_PALETTE[count % SHAPE_PALETTE.length]
    const props: ShapeProps = {
      ...DEFAULT_PROPS,
      ...rect,
      z: this.nextZ(),
      fill,
      text: '',
      fontSize: isText ? 28 : DEFAULT_PROPS.fontSize,
      radius: kind === 'rect' ? 12 : 0,
      opacity: 1,
    }

    const op = this.makeOp({ type: 'create', shapeId: id, kind, props })
    const nextState = applyOp(this.state.state, op)
    this.enqueue(op)

    const defer = isText && options.record !== false
    this.state = {
      ...this.state,
      state: nextState,
      selected: [id],
      tool: 'select',
    }

    const shape = nextState.shapes[id]
    if (options.record !== false && !defer && shape) {
      this.recordHistory(isText ? 'Add text' : 'Add shape', [
        { kind: 'create', shape: cloneShape(shape) },
      ])
    }
    this.emit()
    this.sendPresenceNow()

    if (isText) this.startTextEdit(id, true)
    return id
  }

  duplicateSelection(): void {
    const shapes = this.state.selected
      .map((id) => this.state.state.shapes[id])
      .filter((shape): shape is ShapeRecord => !!shape && !shape.deleted)
    if (shapes.length === 0) return

    let state = this.state.state
    const ops: Op[] = []
    const created: ShapeRecord[] = []
    const ids: string[] = []

    for (const shape of shapes) {
      const id = randomId('shape')
      const live = liveShapes(state)
      const z = live.length === 0 ? firstKey() : keyAfter(live[live.length - 1].props.z)
      const props: ShapeProps = {
        ...shape.props,
        x: shape.props.x + 18,
        y: shape.props.y + 18,
        z,
      }
      const op = this.makeOp({ type: 'create', shapeId: id, kind: shape.kind, props })
      ops.push(op)
      state = applyOp(state, op)
      const record = state.shapes[id]
      if (record) created.push(cloneShape(record))
      ids.push(id)
    }

    this.state = { ...this.state, state, selected: ids }
    for (const op of ops) this.enqueue(op)
    this.recordHistory('Duplicate', created.map((shape) => ({ kind: 'create', shape })))
    this.emit()
    this.sendPresenceNow()
  }

  copySelection(): void {
    const shapes = this.state.selected
      .map((id) => this.state.state.shapes[id])
      .filter((shape): shape is ShapeRecord => !!shape && !shape.deleted)
    if (shapes.length === 0) return
    this.clipboard = shapes.map(cloneShape)
    this.toast(shapes.length === 1 ? 'Copied 1 shape' : `Copied ${shapes.length} shapes`)
  }

  paste(): void {
    if (this.clipboard.length === 0) return
    let state = this.state.state
    const ops: Op[] = []
    const created: ShapeRecord[] = []
    const ids: string[] = []

    for (const clipboardShape of this.clipboard) {
      const id = randomId('shape')
      const live = liveShapes(state)
      const z = live.length === 0 ? firstKey() : keyAfter(live[live.length - 1].props.z)
      const props: ShapeProps = {
        ...clipboardShape.props,
        x: clipboardShape.props.x + 24,
        y: clipboardShape.props.y + 24,
        z,
      }
      const op = this.makeOp({ type: 'create', shapeId: id, kind: clipboardShape.kind, props })
      ops.push(op)
      state = applyOp(state, op)
      const record = state.shapes[id]
      if (record) created.push(cloneShape(record))
      ids.push(id)
    }

    this.state = { ...this.state, state, selected: ids }
    for (const op of ops) this.enqueue(op)
    this.recordHistory('Paste', created.map((shape) => ({ kind: 'create', shape })))
    this.emit()
    this.sendPresenceNow()
  }

  // --------------------------------------------------------------- deletion

  deleteSelection(): void {
    if (this.state.editingTextId) this.commitTextEdit()
    const shapes = this.state.selected
      .map((id) => this.state.state.shapes[id])
      .filter((shape): shape is ShapeRecord => !!shape && !shape.deleted)
    if (shapes.length === 0) return

    let state = this.state.state
    const ops: Op[] = []
    for (const shape of shapes) {
      const op = this.makeOp({ type: 'delete', shapeId: shape.id })
      ops.push(op)
      state = applyOp(state, op)
    }

    this.state = {
      ...this.state,
      state,
      selected: [],
      editingTextId: null,
      tool: this.state.tool,
    }
    for (const op of ops) this.enqueue(op)
    this.recordHistory(
      shapes.length === 1 ? 'Delete' : `Delete ${shapes.length} shapes`,
      shapes.map((shape) => ({ kind: 'delete', shape: cloneShape(shape) })),
    )
    this.emit()
    this.sendPresenceNow()
  }

  private deleteShapeDirect(id: string): void {
    const shape = this.state.state.shapes[id]
    if (!shape || shape.deleted) return
    const op = this.makeOp({ type: 'delete', shapeId: id })
    const state = applyOp(this.state.state, op)
    this.enqueue(op)
    this.state = {
      ...this.state,
      state,
      selected: this.state.selected.filter((selectedId) => selectedId !== id),
    }
    this.emit()
  }

  private createShapeFromSnapshot(shape: ShapeRecord): void {
    if (this.state.state.shapes[shape.id] && !this.state.state.shapes[shape.id].deleted) return
    const op = this.makeOp({
      type: 'create',
      shapeId: shape.id,
      kind: shape.kind,
      props: { ...shape.props },
    })
    const state = applyOp(this.state.state, op)
    this.enqueue(op)
    this.state = { ...this.state, state }
    this.emit()
    this.sendPresenceNow()
  }

  // ------------------------------------------------------------------- text

  startTextEdit(id: string, isNew: boolean): void {
    const shape = this.state.state.shapes[id]
    if (!shape || shape.deleted || shape.kind !== 'text') return
    this.textBaseline = { id, props: { ...shape.props }, isNew }
    this.set({ editingTextId: id, selected: [id], tool: 'select' })
    this.sendPresenceNow()
  }

  updateTextLive(id: string, text: string): void {
    const shape = this.state.state.shapes[id]
    if (!shape || shape.deleted) return
    const fontSize = shape.props.fontSize
    const usable = Math.max(1, shape.props.w - 12)
    const charsPerLine = Math.max(1, Math.floor(usable / (fontSize * 0.56)))
    let lines = 0
    for (const paragraph of text.split('\n')) {
      lines += Math.max(1, Math.ceil(paragraph.length / charsPerLine))
    }
    const height = Math.max(fontSize * 1.3 + 12, lines * fontSize * 1.32 + 12)
    this.updateShapes([{ id, patch: { text, h: height } }], { record: false, coalesce: true })
  }

  commitTextEdit(): void {
    this.flushLiveOps()
    const editingId = this.state.editingTextId
    if (!editingId) return
    const shape = this.state.state.shapes[editingId]
    const baseline = this.textBaseline
    this.textBaseline = null
    this.state = { ...this.state, editingTextId: null }

    if (!shape || shape.deleted) {
      this.emit()
      return
    }

    if (baseline?.isNew) {
      if (shape.props.text.trim() === '') {
        this.deleteShapeDirect(editingId)
      } else {
        this.recordHistory('Add text', [{ kind: 'create', shape: cloneShape(shape) }])
      }
    } else if (baseline && (baseline.props.text !== shape.props.text || baseline.props.h !== shape.props.h)) {
      this.recordHistory('Edit text', [
        {
          kind: 'update',
          shapeId: editingId,
          before: { text: baseline.props.text, h: baseline.props.h },
          after: { text: shape.props.text, h: shape.props.h },
        },
      ])
    }

    this.emit()
    this.sendPresenceNow()
  }

  cancelTextEdit(): void {
    this.flushLiveOps()
    const editingId = this.state.editingTextId
    if (!editingId) return
    const baseline = this.textBaseline
    this.textBaseline = null
    this.state = { ...this.state, editingTextId: null }

    if (baseline?.isNew) {
      this.deleteShapeDirect(editingId)
    } else if (baseline) {
      this.updateShapes(
        [{ id: editingId, patch: { text: baseline.props.text, h: baseline.props.h } }],
        { record: false },
      )
    }
    this.emit()
  }

  // ---------------------------------------------------------------- history

  private recordHistory(label: string, primitives: Primitive[]): void {
    if (!this.recording || primitives.length === 0) return
    this.undoStack.push({ label, primitives })
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift()
    this.redoStack = []
    this.syncHistoryMeta()
  }

  private syncHistoryMeta(): void {
    this.state = {
      ...this.state,
      undoDepth: this.undoStack.length,
      redoDepth: this.redoStack.length,
    }
  }

  undo(): void {
    const entry = this.undoStack.pop()
    if (!entry) return
    this.flushLiveOps()
    this.recording = false
    for (const primitive of [...entry.primitives].reverse()) this.applyInverse(primitive)
    this.recording = true
    this.redoStack.push(entry)
    this.syncHistoryMeta()
    this.emit()
    this.sendPresenceNow()
    this.toast(`Undo ${entry.label.toLowerCase()}`)
  }

  redo(): void {
    const entry = this.redoStack.pop()
    if (!entry) return
    this.flushLiveOps()
    this.recording = false
    for (const primitive of entry.primitives) this.applyForward(primitive)
    this.recording = true
    this.undoStack.push(entry)
    this.syncHistoryMeta()
    this.emit()
    this.sendPresenceNow()
    this.toast(`Redo ${entry.label.toLowerCase()}`)
  }

  private applyForward(primitive: Primitive): void {
    if (primitive.kind === 'create') this.createShapeFromSnapshot(primitive.shape)
    else if (primitive.kind === 'delete') this.deleteShapeDirect(primitive.shape.id)
    else this.updateShapes([{ id: primitive.shapeId, patch: primitive.after }], { record: false })
  }

  private applyInverse(primitive: Primitive): void {
    if (primitive.kind === 'create') this.deleteShapeDirect(primitive.shape.id)
    else if (primitive.kind === 'delete') this.createShapeFromSnapshot(primitive.shape)
    else this.updateShapes([{ id: primitive.shapeId, patch: primitive.before }], { record: false })
  }

  // --------------------------------------------------------------- ordering

  bringToFront(): void {
    const selected = new Set(this.state.selected)
    if (selected.size === 0) return
    const live = liveShapes(this.state.state)
    let last = live.filter((shape) => !selected.has(shape.id)).at(-1)?.props.z ?? null
    const updates: Array<{ id: string; patch: Partial<ShapeProps> }> = []
    for (const shape of live) {
      if (!selected.has(shape.id)) continue
      const z = keyBetween(last, null)
      last = z
      updates.push({ id: shape.id, patch: { z } })
    }
    this.updateShapes(updates, { label: 'Bring to front' })
  }

  sendToBack(): void {
    const selected = new Set(this.state.selected)
    if (selected.size === 0) return
    const live = liveShapes(this.state.state)
    let first = live.filter((shape) => !selected.has(shape.id))[0]?.props.z ?? null
    const updates: Array<{ id: string; patch: Partial<ShapeProps> }> = []
    for (const shape of [...live].reverse()) {
      if (!selected.has(shape.id)) continue
      const z = keyBetween(null, first)
      first = z
      updates.push({ id: shape.id, patch: { z } })
    }
    this.updateShapes(updates, { label: 'Send to back' })
  }

  // --------------------------------------------------------------- selection

  select(ids: string[], additive = false): void {
    const live = new Set(liveShapes(this.state.state).map((shape) => shape.id))
    const filtered = ids.filter((id) => live.has(id))
    const next = additive ? unique([...this.state.selected, ...filtered]) : unique(filtered)
    this.set({ selected: next })
    this.sendPresenceNow()
  }

  toggleSelect(id: string): void {
    const has = this.state.selected.includes(id)
    this.select(has ? this.state.selected.filter((item) => item !== id) : [...this.state.selected, id])
  }

  selectAll(): void {
    this.select(liveShapes(this.state.state).map((shape) => shape.id))
  }

  clearSelection(): void {
    if (this.state.selected.length === 0) return
    this.set({ selected: [] })
    this.sendPresenceNow()
  }

  // ---------------------------------------------------------------- camera

  setViewport(w: number, h: number): void {
    if (this.state.viewport.w === w && this.state.viewport.h === h) return
    this.state = { ...this.state, viewport: { w, h } }
    if (!this.hasFit && w > 0 && h > 0) {
      if (liveShapes(this.state.state).length === 0) this.centerOrigin()
      else this.fitToContent()
    } else {
      this.emit()
    }
  }

  setCamera(camera: Camera, persist = true): void {
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, camera.scale))
    if (
      this.state.camera.x === camera.x &&
      this.state.camera.y === camera.y &&
      this.state.camera.scale === scale
    ) {
      return
    }
    this.state = { ...this.state, camera: { ...camera, scale } }
    if (persist) this.scheduleCameraSave()
    this.emit()
  }

  panBy(dx: number, dy: number): void {
    const { camera } = this.state
    this.setCamera({ ...camera, x: camera.x - dx / camera.scale, y: camera.y - dy / camera.scale })
  }

  zoomAt(screen: Point, factor: number): void {
    const { camera } = this.state
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, camera.scale * factor))
    if (scale === camera.scale) return
    const worldX = screen.x / camera.scale + camera.x
    const worldY = screen.y / camera.scale + camera.y
    this.setCamera({
      scale,
      x: worldX - screen.x / scale,
      y: worldY - screen.y / scale,
    })
  }

  zoomTo(scale: number): void {
    const { viewport, camera } = this.state
    const center = { x: viewport.w / 2, y: viewport.h / 2 }
    const worldX = center.x / camera.scale + camera.x
    const worldY = center.y / camera.scale + camera.y
    this.setCamera({
      scale,
      x: worldX - center.x / scale,
      y: worldY - center.y / scale,
    })
  }

  zoomBy(factor: number): void {
    this.zoomTo(this.state.camera.scale * factor)
  }

  centerOrigin(): void {
    const { viewport } = this.state
    if (viewport.w === 0 || viewport.h === 0) return
    this.setCamera({ x: -viewport.w / 2, y: -viewport.h / 2, scale: 1 })
    this.hasFit = true
  }

  fitToContent(): void {
    const { viewport } = this.state
    if (viewport.w === 0 || viewport.h === 0) return
    const shapes = liveShapes(this.state.state)
    if (shapes.length === 0) {
      this.hasFit = true
      this.centerOrigin()
      return
    }
    const bounds = boundsOf(shapes)
    if (!bounds) return
    const pad = Math.min(120, Math.max(48, Math.min(viewport.w, viewport.h) * 0.08))
    const scale = Math.min(
      1.6,
      Math.max(
        MIN_SCALE,
        Math.min((viewport.w - pad * 2) / Math.max(1, bounds.w), (viewport.h - pad * 2) / Math.max(1, bounds.h)),
      ),
    )
    this.hasFit = true
    this.setCamera({
      scale,
      x: bounds.x + bounds.w / 2 - viewport.w / (2 * scale),
      y: bounds.y + bounds.h / 2 - viewport.h / (2 * scale),
    })
  }

  private scheduleCameraSave(): void {
    if (this.cameraTimer !== null) window.clearTimeout(this.cameraTimer)
    this.cameraTimer = window.setTimeout(() => {
      this.cameraTimer = null
      this.saveCameraNow()
    }, 350)
  }

  private saveCameraNow(): void {
    if (!this.state.docId) return
    try {
      localStorage.setItem(CAMERA_PREFIX + this.state.docId, JSON.stringify(this.state.camera))
    } catch {
      // ignore quota/private mode
    }
  }

  // -------------------------------------------------------------- presence

  setCursor(world: Point | null): void {
    this.cursorWorld = world
    this.sendPresenceThrottled()
  }

  setName(name: string): void {
    const cleaned = name.replace(/\s+/g, ' ').trim().slice(0, 48) || this.state.name
    this.state = { ...this.state, name: cleaned }
    try {
      localStorage.setItem(NAME_KEY, cleaned)
    } catch {
      // ignore
    }
    this.emit()
    this.sendPresenceNow()
  }

  private sendPresenceThrottled(): void {
    const now = performance.now()
    if (now - this.lastPresenceAt < 45) return
    this.lastPresenceAt = now
    this.connection?.sendPresence()
  }

  private sendPresenceNow(): void {
    this.lastPresenceAt = performance.now()
    this.connection?.sendPresence()
  }

  setSpaceDown(down: boolean): void {
    if (this.state.spaceDown === down) return
    this.set({ spaceDown: down })
  }

  setTool(tool: Tool): void {
    if (this.state.editingTextId) this.commitTextEdit()
    this.set({ tool })
    if (tool !== 'select') this.clearSelection()
  }

  // ------------------------------------------------------------------- docs

  setDocsOpen(open: boolean): void {
    this.set({ docsOpen: open })
  }

  async refreshDocs(): Promise<void> {
    try {
      const response = await fetch('/api/docs')
      if (!response.ok) return
      const payload = (await response.json()) as { docs: DocMeta[] }
      this.applyDocs(payload.docs)
    } catch {
      // offline; keep the current list
    }
  }

  applyDocs(docs: DocMeta[]): void {
    const current = docs.find((doc) => doc.id === this.state.docId)
    this.state = {
      ...this.state,
      docs,
      docName: current?.name ?? this.state.docName,
    }
    this.emit()
  }

  async createDoc(): Promise<DocMeta | null> {
    try {
      const response = await fetch('/api/docs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Untitled canvas' }),
      })
      if (!response.ok) throw new Error('could not create canvas')
      const payload = (await response.json()) as { doc: DocMeta }
      return payload.doc
    } catch (err) {
      this.toast((err as Error).message)
      return null
    }
  }

  async renameCurrentDoc(name: string): Promise<void> {
    const cleaned = name.trim().slice(0, 80)
    if (!cleaned || cleaned === this.state.docName) return
    try {
      const response = await fetch(`/api/docs/${encodeURIComponent(this.state.docId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: cleaned }),
      })
      if (!response.ok) throw new Error('rename failed')
      const payload = (await response.json()) as { doc: DocMeta }
      this.state = {
        ...this.state,
        docName: payload.doc.name,
        docs: this.state.docs.map((doc) => (doc.id === payload.doc.id ? payload.doc : doc)),
      }
      this.emit()
    } catch (err) {
      this.toast((err as Error).message)
    }
  }

  openDoc(id: string): void {
    if (id === this.state.docId) {
      this.setDocsOpen(false)
      return
    }
    const url = new URL(location.href)
    url.searchParams.set('doc', id)
    location.href = url.toString()
  }

  showToast(text: string): void {
    this.toast(text)
  }

  private toast(text: string): void {
    const id = ++this.toastCounter
    this.set({ toast: { id, text } })
    window.setTimeout(() => {
      if (this.state.toast?.id === id) this.set({ toast: null })
    }, 2600)
  }

  async copyLink(): Promise<void> {
    try {
      await navigator.clipboard.writeText(location.href)
      this.toast('Link copied — open it in another tab')
    } catch {
      this.toast('Copy failed — use the address bar')
    }
  }
}

export const store = new ApertureStore()

export function useAppState(): AppState {
  return useSyncExternalStore(store.subscribe, store.get, store.get)
}

export function shallowEqual<T extends Record<string, unknown>>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.is(a[key], b[key])) return false
  }
  return true
}

/**
 * Subscribe to a slice and keep the previous value when `isEqual` says the
 * derived slice did not change. This keeps camera pans and presence updates
 * from re-rendering every panel.
 */
export function useAppSelector<T>(
  selector: (state: AppState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const selectorRef = useRef(selector)
  const isEqualRef = useRef(isEqual)
  selectorRef.current = selector
  isEqualRef.current = isEqual
  const cache = useRef<{ state: AppState; selector: (state: AppState) => T; value: T } | null>(null)

  const getSnapshot = useCallback(() => {
    const state = store.get()
    const selectorNow = selectorRef.current
    const previous = cache.current
    if (previous && previous.state === state && previous.selector === selectorNow) return previous.value
    const value = selectorNow(state)
    if (previous && isEqualRef.current(previous.value, value)) {
      cache.current = { state, selector: selectorNow, value: previous.value }
      return previous.value
    }
    cache.current = { state, selector: selectorNow, value }
    return value
  }, [])

  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
}

