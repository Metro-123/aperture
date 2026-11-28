import { WebSocket } from 'ws'
import type { DocMeta, DocState, Op, Peer, ServerMessage } from '../shared/types.ts'
import { applyOp, maxClock } from '../shared/crdt.ts'
import { colorForReplica } from '../shared/ids.ts'
import {
  describeMessage,
  sanitizeName,
  sanitizeOp,
  sanitizePresence,
} from '../shared/sanitize.ts'
import * as store from './db.ts'

const SNAPSHOT_DEBOUNCE_MS = 1200
const OP_BUDGET_PER_SEC = 300
const OP_BURST = 600
const MAX_WARNINGS = 25

type Client = {
  socket: WebSocket
  peer: Peer
  alive: boolean
  tokens: number
  lastRefill: number
  warnings: number
}

export type Room = {
  doc: DocMeta
  state: DocState
  seq: number
  maxClock: number
  clients: Map<string, Client>
  snapshotTimer: NodeJS.Timeout | null
}

const rooms = new Map<string, Room>()

function send(socket: WebSocket, message: ServerMessage): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message))
  }
}

function broadcast(room: Room, message: ServerMessage, exceptReplica?: string): void {
  const payload = JSON.stringify(message)
  for (const client of room.clients.values()) {
    if (client.peer.replica === exceptReplica) continue
    if (client.socket.readyState === WebSocket.OPEN) client.socket.send(payload)
  }
}

function getRoom(docId: string): Room | null {
  const existing = rooms.get(docId)
  if (existing) return existing

  const loaded = store.loadDocument(docId)
  if (!loaded) return null

  const room: Room = {
    doc: loaded.doc,
    state: loaded.state,
    seq: loaded.seq,
    maxClock: maxClock(loaded.state),
    clients: new Map(),
    snapshotTimer: null,
  }
  rooms.set(docId, room)
  return room
}

function scheduleSnapshot(room: Room): void {
  if (room.snapshotTimer) return
  room.snapshotTimer = setTimeout(() => {
    room.snapshotTimer = null
    if (room.seq > 0) store.saveSnapshot(room.doc.id, room.seq, room.state)
  }, SNAPSHOT_DEBOUNCE_MS)
  room.snapshotTimer.unref?.()
}

function flushRoom(room: Room): void {
  if (room.snapshotTimer) {
    clearTimeout(room.snapshotTimer)
    room.snapshotTimer = null
  }
  if (room.seq > 0) store.saveSnapshot(room.doc.id, room.seq, room.state)
  else store.touchDoc(room.doc.id)
}

/** Attach a websocket to a document room. Returns false if the doc is gone. */
export function joinDocument(
  socket: WebSocket,
  docId: string,
  replica: string,
  rawName: string,
): boolean {
  const room = getRoom(docId)
  if (!room) return false

  const name = sanitizeName(rawName)
  const now = Date.now()

  const existing = room.clients.get(replica)
  if (existing && existing.socket !== socket) {
    room.clients.delete(replica)
    try {
      existing.socket.close(4001, 'replaced by a newer connection')
    } catch {
      // already closing
    }
  }

  const peer: Peer = {
    replica,
    name,
    color: colorForReplica(replica),
    cursor: null,
    selection: [],
    lastSeen: now,
  }

  const client: Client = {
    socket,
    peer,
    alive: true,
    tokens: OP_BURST,
    lastRefill: now,
    warnings: 0,
  }
  room.clients.set(replica, client)

  const peers: Peer[] = []
  for (const other of room.clients.values()) {
    if (other.peer.replica !== replica) peers.push(other.peer)
  }

  send(socket, {
    type: 'init',
    doc: room.doc,
    state: room.state,
    seq: room.seq,
    you: peer,
    peers,
    serverTime: now,
  })
  broadcast(room, { type: 'presence', peer }, replica)
  return true
}

function warn(room: Room, client: Client, message: string): void {
  client.warnings++
  send(client.socket, { type: 'error', message })
  if (client.warnings > MAX_WARNINGS) {
    client.socket.close(4008, 'too many invalid messages')
  }
  void room
}

function takeToken(client: Client, now: number): boolean {
  const elapsed = (now - client.lastRefill) / 1000
  if (elapsed > 0) {
    client.tokens = Math.min(OP_BURST, client.tokens + elapsed * OP_BUDGET_PER_SEC)
    client.lastRefill = now
  }
  if (client.tokens < 1) return false
  client.tokens -= 1
  return true
}

export function handleMessage(
  raw: string | Buffer,
  docId: string,
  replica: string,
  socket: WebSocket,
): void {
  const room = rooms.get(docId)
  if (!room) return
  const client = room.clients.get(replica)
  if (!client || client.socket !== socket) return

  let parsed: unknown
  try {
    parsed = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
  } catch {
    warn(room, client, 'malformed message')
    return
  }

  if (!parsed || typeof parsed !== 'object') {
    warn(room, client, 'malformed message')
    return
  }

  const message = parsed as Record<string, unknown>
  const now = Date.now()
  client.peer.lastSeen = now

  if (message.type === 'op') {
    if (!takeToken(client, now)) {
      warn(room, client, 'rate limit exceeded')
      return
    }
    const op: Op | null = sanitizeOp(message.op, docId, replica)
    if (!op) {
      warn(room, client, 'invalid operation')
      return
    }
    if (op.clock > room.maxClock + 1_000_000) {
      warn(room, client, 'clock too far ahead')
      return
    }

    const seq = room.seq + 1
    if (!store.appendOp(room.doc.id, seq, op)) {
      // Reconnect replay: already durable. Acknowledge so the client can drop
      // it from its pending queue, but don't rebroadcast.
      send(client.socket, { type: 'ack', opIds: [op.id] })
      return
    }

    room.seq = seq
    room.state = applyOp(room.state, op)
    room.maxClock = Math.max(room.maxClock, op.clock)
    broadcast(room, { type: 'op', seq, op })
    scheduleSnapshot(room)
    return
  }

  if (message.type === 'presence') {
    const presence = sanitizePresence(message)
    if (!presence) {
      warn(room, client, 'invalid presence')
      return
    }
    client.peer.cursor = presence.cursor
    client.peer.selection = presence.selection
    client.peer.name = presence.name
    broadcast(room, { type: 'presence', peer: client.peer }, replica)
    return
  }

  if (message.type === 'ping') {
    send(client.socket, { type: 'pong', at: typeof message.at === 'number' ? message.at : now })
    return
  }

  warn(room, client, `unknown message type: ${describeMessage(parsed)}`)
}

export function leaveDocument(docId: string, replica: string, socket: WebSocket): void {
  const room = rooms.get(docId)
  if (!room) return
  const client = room.clients.get(replica)
  if (!client || client.socket !== socket) return

  room.clients.delete(replica)
  broadcast(room, { type: 'leave', replica })

  if (room.clients.size === 0) {
    flushRoom(room)
    rooms.delete(docId)
  }
}

export function startHeartbeat(): void {
  const timer = setInterval(() => {
    const now = Date.now()
    for (const room of rooms.values()) {
      for (const client of room.clients.values()) {
        if (!client.alive) {
          client.socket.terminate()
          continue
        }
        client.alive = false
        try {
          client.socket.ping()
        } catch {
          // socket is already gone; close handler will clean up
        }
        if (now - client.peer.lastSeen > 60_000) client.socket.terminate()
      }
    }
  }, 25_000)
  timer.unref?.()
}

export function markAlive(docId: string, replica: string): void {
  const room = rooms.get(docId)
  if (!room) return
  const client = room.clients.get(replica)
  if (client) client.alive = true
}

export function flushAll(): void {
  for (const room of rooms.values()) flushRoom(room)
  rooms.clear()
}

export function stats(): { rooms: number; clients: number } {
  let clients = 0
  for (const room of rooms.values()) clients += room.clients.size
  return { rooms: rooms.size, clients }
}
