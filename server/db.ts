import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { DocMeta, DocState, Op } from '../shared/types.ts'
import { applyOp, emptyState } from '../shared/crdt.ts'
import { sanitizeName } from '../shared/sanitize.ts'
import { randomId } from '../shared/ids.ts'
import { buildWelcomeOps } from './seed.ts'

const DATA_DIR = process.env.APERTURE_DATA
  ? resolve(process.env.APERTURE_DATA)
  : resolve(process.cwd(), 'data')
const DB_PATH = process.env.APERTURE_DB
  ? resolve(process.env.APERTURE_DB)
  : resolve(DATA_DIR, 'aperture.db')

mkdirSync(dirname(DB_PATH), { recursive: true })

const db = new DatabaseSync(DB_PATH)

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ops (
    doc_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    op_id TEXT NOT NULL,
    replica TEXT NOT NULL,
    clock INTEGER NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (doc_id, seq),
    UNIQUE (op_id)
  );

  CREATE INDEX IF NOT EXISTS ops_doc_seq ON ops (doc_id, seq);

  CREATE TABLE IF NOT EXISTS snapshots (
    doc_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`)

const insertDocStmt = db.prepare(
  `INSERT INTO documents (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
)
const listDocsStmt = db.prepare(
  `SELECT id, name, created_at, updated_at FROM documents ORDER BY updated_at DESC`,
)
const getDocStmt = db.prepare(
  `SELECT id, name, created_at, updated_at FROM documents WHERE id = ?`,
)
const renameDocStmt = db.prepare(`UPDATE documents SET name = ?, updated_at = ? WHERE id = ?`)
const touchDocStmt = db.prepare(`UPDATE documents SET updated_at = ? WHERE id = ?`)
const insertOpStmt = db.prepare(
  `INSERT OR IGNORE INTO ops (doc_id, seq, op_id, replica, clock, data, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?)`,
)
const opsAfterStmt = db.prepare(
  `SELECT seq, data FROM ops WHERE doc_id = ? AND seq > ? ORDER BY seq ASC`,
)
const getSnapshotStmt = db.prepare(`SELECT seq, data FROM snapshots WHERE doc_id = ?`)
const upsertSnapshotStmt = db.prepare(
  `INSERT INTO snapshots (doc_id, seq, data, updated_at) VALUES (?, ?, ?, ?)
   ON CONFLICT (doc_id) DO UPDATE SET seq = excluded.seq, data = excluded.data,
     updated_at = excluded.updated_at`,
)
const countDocsStmt = db.prepare(`SELECT COUNT(*) AS n FROM documents`)

type Row = Record<string, unknown>

function rowToDoc(row: Row): DocMeta {
  return {
    id: String(row.id),
    name: String(row.name),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export function dbPath(): string {
  return DB_PATH
}

export function listDocs(): DocMeta[] {
  return (listDocsStmt.all() as Row[]).map(rowToDoc)
}

export function getDoc(id: string): DocMeta | null {
  const row = getDocStmt.get(id) as Row | undefined
  return row ? rowToDoc(row) : null
}

export function createDoc(name?: string): DocMeta {
  const now = Date.now()
  const doc: DocMeta = {
    id: randomId('doc'),
    name: sanitizeName(name && name.trim() ? name : 'Untitled canvas'),
    createdAt: now,
    updatedAt: now,
  }
  insertDocStmt.run(doc.id, doc.name, doc.createdAt, doc.updatedAt)
  return doc
}

export function renameDoc(id: string, name: string): DocMeta | null {
  const cleaned = sanitizeName(name)
  const res = renameDocStmt.run(cleaned, Date.now(), id)
  if (Number(res.changes) === 0) return null
  return getDoc(id)
}

export function touchDoc(id: string): void {
  touchDocStmt.run(Date.now(), id)
}

/**
 * Append one op at the given sequence. Returns false when the op id was
 * already stored (a reconnect replay), in which case nothing changed.
 */
export function appendOp(docId: string, seq: number, op: Op): boolean {
  const res = insertOpStmt.run(
    docId,
    seq,
    op.id,
    op.replica,
    op.clock,
    JSON.stringify(op),
    Date.now(),
  )
  return Number(res.changes) > 0
}

export type LoadedDocument = {
  doc: DocMeta
  state: DocState
  seq: number
}

/** Load a document by replaying its latest snapshot plus the remaining op log. */
export function loadDocument(id: string): LoadedDocument | null {
  const doc = getDoc(id)
  if (!doc) return null

  const snap = getSnapshotStmt.get(id) as Row | undefined
  let state = emptyState()
  let seq = 0

  if (snap) {
    try {
      const parsed = JSON.parse(String(snap.data)) as DocState
      if (parsed && typeof parsed === 'object' && parsed.shapes) {
        state = parsed
        seq = Number(snap.seq)
      }
    } catch {
      state = emptyState()
      seq = 0
    }
  }

  for (const row of opsAfterStmt.all(id, seq) as Row[]) {
    try {
      state = applyOp(state, JSON.parse(String(row.data)) as Op)
      seq = Number(row.seq)
    } catch {
      // Skip corrupt rows rather than refusing to open the document.
    }
  }

  return { doc, state, seq }
}

export function saveSnapshot(docId: string, seq: number, state: DocState): void {
  const now = Date.now()
  upsertSnapshotStmt.run(docId, seq, JSON.stringify(state), now)
  touchDocStmt.run(now, docId)
}

/** Insert the seed composition for the first-run document. */
export function ensureWelcomeDoc(): DocMeta | null {
  const count = Number((countDocsStmt.get() as Row).n)
  if (count > 0) return null

  const doc = createDoc('Welcome to Aperture')
  const ops = buildWelcomeOps(doc.id)
  db.exec('BEGIN')
  try {
    ops.forEach((op, index) => {
      appendOp(doc.id, index + 1, op)
    })
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return doc
}

export function closeDb(): void {
  try {
    db.close()
  } catch {
    // already closed
  }
}
