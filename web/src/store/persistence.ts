import type { DocMeta, DocState, Op } from '../../../shared/types.ts'

/**
 * Durable client-side cache.
 *
 * Snapshots and the outbox live in separate object stores so a keystroke only
 * has to rewrite the (small) outbox synchronously with the edit. The snapshot
 * is coalesced, and replaying snapshot + outbox reconstructs the exact local
 * view after a reload. IndexedDB is best-effort: private windows and storage
 * failures quietly fall back to an in-memory session.
 */

const DB_NAME = 'aperture'
const DB_VERSION = 1
const META_STORE = 'meta'
const SNAPSHOT_STORE = 'snapshots'
const OUTBOX_STORE = 'outbox'
const DOCS_KEY = 'docs'

export type CachedDocument = {
  doc: DocMeta
  state: DocState
  seq: number
  pending: Op[]
  savedAt: number
}

type SnapshotRecord = {
  id: string
  doc: DocMeta
  state: DocState
  seq: number
  savedAt: number
}

type OutboxRecord = {
  id: string
  ops: Op[]
}

let dbPromise: Promise<IDBDatabase | null> | null = null
let writeQueue: Promise<void> = Promise.resolve()

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null)
      return
    }
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION)
    } catch {
      resolve(null)
      return
    }
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE)
      if (!db.objectStoreNames.contains(SNAPSHOT_STORE)) db.createObjectStore(SNAPSHOT_STORE, { keyPath: 'id' })
      if (!db.objectStoreNames.contains(OUTBOX_STORE)) db.createObjectStore(OUTBOX_STORE, { keyPath: 'id' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => resolve(null)
    request.onblocked = () => resolve(null)
  })
  return dbPromise
}

function requestResult<T>(request: IDBRequest<T>): Promise<T | null> {
  return new Promise((resolve) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => resolve(null)
  })
}

function waitForTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => resolve()
    tx.onabort = () => resolve()
  })
}

function serialize<T>(task: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(task, task)
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

export async function readCachedDocs(): Promise<DocMeta[]> {
  const db = await openDb()
  if (!db) return []
  try {
    const tx = db.transaction(META_STORE, 'readonly')
    const value = await requestResult(tx.objectStore(META_STORE).get(DOCS_KEY))
    return Array.isArray(value) ? (value as DocMeta[]) : []
  } catch {
    return []
  }
}

export function writeCachedDocs(docs: DocMeta[]): void {
  void serialize(async () => {
    const db = await openDb()
    if (!db) return
    try {
      const tx = db.transaction(META_STORE, 'readwrite')
      tx.objectStore(META_STORE).put(docs, DOCS_KEY)
      await waitForTransaction(tx)
    } catch {
      // Best effort.
    }
  })
}

export async function readCachedDoc(id: string): Promise<CachedDocument | null> {
  const db = await openDb()
  if (!db) return null
  try {
    const tx = db.transaction([SNAPSHOT_STORE, OUTBOX_STORE], 'readonly')
    const snapshot = (await requestResult(tx.objectStore(SNAPSHOT_STORE).get(id))) as SnapshotRecord | null
    const outbox = (await requestResult(tx.objectStore(OUTBOX_STORE).get(id))) as OutboxRecord | null
    if (!snapshot || !snapshot.state || !snapshot.state.shapes) return null
    return {
      doc: snapshot.doc,
      state: snapshot.state,
      seq: Number.isFinite(snapshot.seq) ? snapshot.seq : 0,
      pending: Array.isArray(outbox?.ops) ? outbox.ops : [],
      savedAt: Number.isFinite(snapshot.savedAt) ? snapshot.savedAt : 0,
    }
  } catch {
    return null
  }
}

export function writeCachedSnapshot(
  doc: DocMeta,
  state: DocState,
  seq: number,
): void {
  const record: SnapshotRecord = { id: doc.id, doc, state, seq, savedAt: Date.now() }
  void serialize(async () => {
    const db = await openDb()
    if (!db) return
    try {
      const tx = db.transaction(SNAPSHOT_STORE, 'readwrite')
      tx.objectStore(SNAPSHOT_STORE).put(record)
      await waitForTransaction(tx)
    } catch {
      // Best effort.
    }
  })
}

export function writeCachedOutbox(docId: string, ops: Op[]): void {
  if (!docId) return
  const record: OutboxRecord = { id: docId, ops }
  void serialize(async () => {
    const db = await openDb()
    if (!db) return
    try {
      const tx = db.transaction(OUTBOX_STORE, 'readwrite')
      tx.objectStore(OUTBOX_STORE).put(record)
      await waitForTransaction(tx)
    } catch {
      // Best effort.
    }
  })
}
