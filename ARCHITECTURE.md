# Aperture architecture

This document walks the vertical slice end to end: the domain model, the CRDT,
the client store, the transport, the server, and the persistence layer.

## 1. Goals

Aperture is a working answer to a narrow question: *what does it take to make a
multiplayer canvas feel instant and still be durable?*

The slice optimizes for:

1. **Instant local feedback.** A pointer move never waits for the network. Local
   ops apply against the same reducer the server and remote peers use.
2. **Convergence.** Any two replicas that have seen the same set of ops render the
   same document, regardless of arrival order (under causal delivery).
3. **Durability.** Every accepted op is appended to SQLite before it is fanned out.
   Snapshots are an accelerator, not the source of truth. The browser keeps a
   second durability tier in IndexedDB: a coalesced snapshot plus the outbox.
4. **A small, inspectable stack.** React + Canvas 2D on the client; Node 24,
   `ws`, and `node:sqlite` on the server. No external services.

Non-goals for this slice: authentication, document permissions, rich text,
images, comments, plugins, horizontal scaling, service-worker/offline bundle
delivery, and unbounded offline history.

## 2. Runtime topology

```
                    ┌─────────────────────────────────────────────┐
                    │                Node process                 │
                    │                                             │
  Browser A ──────► │  HTTP  /api/health, /api/docs, /api/docs/:id │
  (React + Canvas   │        PATCH rename, POST create            │
   + IndexedDB       │                                             │
   cache + outbox)   │                                             │
                    │                                             │
                    │  WS    /ws?doc=…&replica=…&name=…            │
  Browser B ──────► │        upgrade → room join → init           │
                    │        op / presence / ping messages        │
                    │                                             │
                    │  rooms: Map<docId, Room>                    │
                    │    state / seq / maxClock                  │
                    │    clients: Map<replica, Client>            │
                    │    snapshotTimer                            │
                    │                                             │
                    │  SQLite (node:sqlite, WAL)                  │
                    │    documents | ops | snapshots              │
                    └─────────────────────────────────────────────┘
```

In development Vite runs on `5173` and proxies `/api` and `/ws` to `8787`, so the
browser sees one origin. In production the Node server serves `dist/web` itself
and handles the websocket upgrade on the same port.

The server runs TypeScript directly via Node 24 type stripping. Shared modules
therefore use explicit `.ts` import specifiers and avoid TypeScript-only runtime
constructs (`enum`, `namespace`, parameter properties).

## 3. Domain model

### 3.1 Shapes and versions

A document is a map from shape id to a `ShapeRecord`:

```ts
type ShapeRecord = {
  id: string
  kind: 'rect' | 'ellipse' | 'text'
  props: ShapeProps        // x, y, w, h, fill, stroke, radius, opacity, text, fontSize, z
  v: Partial<Record<ShapePropKey | 'kind', Version>>
  deleted?: Version        // tombstone
}

type Version = { c: number; r: string }  // Lamport counter, replica id
```

Every mutable property is an **independent last-writer-wins register**. `v[key]`
is the version of the last write to that property. Versions are compared by
`(c, r)`:

- the higher Lamport counter wins;
- equal counters are broken by the lexicographically larger replica id.

That pair is a total order, so two replicas cannot disagree about which write is
newer, even when the writes were generated concurrently.

### 3.2 The reducer

`shared/crdt.ts` exposes a pure `applyOp(state, op): DocState`. It returns the
same state reference for a stale/no-op op and otherwise clones exactly one shape.
That matters for React's `useSyncExternalStore`: unchanged remote ops and
duplicates do not cause render work.

**Create**

- If no record exists, stamp every property and `kind` with the op version.
- If a record exists, merge property by property: keep the newer version.
- A create newer than a tombstone clears the tombstone (this is how undo of a
  delete works). A create older than the tombstone is ignored.

**Update**

- Ignored if the shape does not exist or is tombstoned. Only a create can restore.
- For each key in the patch, apply the value only if the op version is newer than
  the property's current version.
- This makes concurrent edits to different properties (say, one peer moves X and
  another changes fill) both survive.

**Delete**

- Ignored if the shape does not exist.
- Ignored if the delete version is not newer than the shape's latest
  create/restore version. Without this check, a delayed concurrent delete could
  tombstone a shape that was already restored by a newer undo.
- Ignored if the existing tombstone is at least as new.
- Otherwise clone the record and set `deleted`. Properties are intentionally kept
  so a later restore can carry a complete snapshot.

### 3.3 Causal delivery

The reducer is commutative for concurrent writes, but it is not a full
causal-delivery implementation: an update that arrives before the create it
modifies is dropped because there is no record to patch. That is acceptable here
because the server assigns a monotonically increasing `seq` per document and
broadcasts ops in that order. A client only sends an update after the create has
been enqueued, and reconnects replay pending ops ordered by Lamport clock. The
practical contract is:

> The server log provides causal order. The CRDT makes concurrent writes,
> duplicate delivery, and late deletes commutative.

The tests encode that contract explicitly.

### 3.4 Z-order

Paint order is a string `props.z`. `shared/order.ts` implements fractional
indexing over a 62-character alphabet:

- `firstKey()` returns `V`.
- `keyBetween(a, b)` returns a key strictly between two keys, or below/above
  when one side is `null`.
- `keyAfter` / `keyBefore` are convenience wrappers.

Bring-to-front and send-to-back only touch the selected shapes. Inserting
between neighbours never rewrites siblings. Sorting is `(z, id)` so ties remain
stable. The algorithm descends into the upper key when the lower side is
unbounded and the key starts at digit `0`, which keeps repeated "send to back"
operations working.

### 3.5 Operations

```ts
type OpBase = { id: string; doc: string; replica: string; clock: number }

type CreateOp = OpBase & { type: 'create'; shapeId; kind; props }
type UpdateOp = OpBase & { type: 'update'; shapeId; patch: Partial<ShapeProps> }
type DeleteOp = OpBase & { type: 'delete'; shapeId }
```

Op ids are globally unique (`crypto.randomUUID` with a prefix). The server stores
them in a `UNIQUE` column; replaying an op that is already durable returns
`false`, the server acks it without rebroadcasting, and the client drops it from
its pending map. Ops are therefore idempotent at both the transport and reducer
levels.

## 4. Client

### 4.1 External store

`web/src/store/store.ts` is a singleton store read through
`useSyncExternalStore`. `store.get()` returns the latest state for imperative
code (pointer handlers, keyboard shortcuts, transport callbacks). `useAppState()`
subscribes React to the whole state; `useAppSelector(selector, isEqual)` subscribes
to a derived slice and keeps the previous value when `isEqual` says it did not
change. Panels use selectors so camera pans and presence pings do not re-render
the inspector or toolbar.

The state contains three kinds of data:

| Kind            | Examples                                      | Synced? |
| --------------- | --------------------------------------------- | ------- |
| Document        | `state.shapes`, `seq`, `clock`                | yes     |
| Presence        | name, cursor, selection, peers, connection    | ephemeral |
| Local UI        | camera, tool, selected ids, editingTextId, toasts | no  |

Selection is deliberately local. It is broadcast as presence for peer outlines,
but a remote selection never changes your own selection.

### 4.2 Optimistic apply and the pending queue

When an action runs:

1. Build an `OpDraft`.
2. Stamp `id`, `doc`, `replica`, and `clock = max(local clock, maxClock(state)) + 1`.
3. Apply it to the local state with the shared reducer.
4. Add it to `pending`, persist the outbox to IndexedDB, and `sendOp` if open.
5. `emit()` so React and the canvas redraw immediately.

`pending` is a `Map<opId, Op>`. An `ack` (or the server rebroadcast of your own
op) removes it. A disconnect does not roll anything back; the queue simply keeps
growing until the socket returns. Every pending change is written to the
IndexedDB outbox, so a refresh while offline keeps the unsent edits.

`web/src/store/persistence.ts` stores three things: the document list, a
coalesced `{ state, seq }` snapshot per document, and the outbox. Snapshot writes
are debounced by 350 ms and skipped when neither the document state nor `seq`
changed, so camera pans and presence updates do not rewrite the document. Writes
are serialized through one promise chain. Boot reads the cache first; the server
`/api/docs` list is fetched in the background and replaces the cached metadata
when available.

High-frequency interactions use a second path. `updateShapes(..., { coalesce: true })`
applies each pointer move locally but keeps only the newest op per shape in a
45 ms buffer. On flush, those ops enter `pending`, the outbox is persisted, and
the latest op is sent. Drag/resize commit, text commit/cancel, color/opacity blur,
and undo/redo force a flush so history and the wire always observe the final
value. This cuts a drag from one websocket frame per pointer event to roughly
20 per second without changing convergence: LWW still picks the highest clock.

When a new connection receives `init`:

1. Start from the server snapshot.
2. Re-apply every pending op, sorted by Lamport clock.
3. Set local clock to `max(pending clocks, server clock)`.
4. Clear undo/redo (the history belongs to the previous session).
5. Send presence, then resend every pending op.

This is why a reconnect is safe: the client never assumes the server saw the
last few ops.

### 4.3 Undo and redo

History entries are **transactions**, not raw ops:

```ts
type Primitive =
  | { kind: 'create'; shape: ShapeRecord }
  | { kind: 'update'; shapeId; before; after }
  | { kind: 'delete'; shape: ShapeRecord }
```

- A drag captures `{x, y}` of the selection at pointer-down and records one
  `Move` entry at pointer-up.
- A resize records one `Resize` entry with `{x,y,w,h}`.
- Undo applies the inverse primitive through the normal op pipeline, but with
  recording paused, so the inverse becomes a new op that peers can merge.
- Redo replays the forward primitive the same way.
- History is capped at 100 entries and is not persisted.

Because undo is just a newer create/update/delete op, it is collaborative: your
undo can lose to a still newer remote write, exactly like any other write.

### 4.4 Presence and camera

- Name is stored in `localStorage`; a friendly name is generated on first run.
- Replica id is per tab in `sessionStorage`, so two tabs are two replicas.
- Presence (cursor, selection, name) is sent on change with a throttle and every
  4 seconds as a heartbeat.
- Peers older than a few seconds are pruned; the server also terminates sockets
  that stop responding after 60 seconds.
- Camera `{x, y, scale}` is per document in `localStorage`, so a refresh returns
  you to the same place.
- The first time a document opens with a viewport, the camera fits the content.
  An empty document is centered on the origin.

The canonical transform is:

```
screen = (world - camera) * scale
world  = screen / scale + camera
```

### 4.5 Transport

`web/src/net/connection.ts` owns the socket. It is intentionally dumb: it never
mutates document state and only calls store handlers.

- URL: `/ws?doc=<id>&replica=<id>&name=<name>`.
- Reconnect: exponential backoff from ~500 ms, capped at 10 s, with jitter.
- `online` / `visibilitychange` triggers an immediate retry.
- `offline` flips the status to offline and closes the socket, because a socket
  can remain half-open across a network change. The scheduled retry short-circuits
  while `navigator.onLine` is false; the next `online` event reconnects.
- Every `init` triggers presence + pending replay.
- Server `ack` (or your own op echoed back) removes pending ops.

### 4.6 Boot and error boundaries

`App.tsx` reads `cachedDocs` and the best cached snapshot before contacting the
server:

1. Prefer the `?doc=` id, then the most recently cached canvas.
2. If that id has no cache, try other cached documents so an offline reload can
   still open something useful.
3. Start the store from the cache (status `offline`, `booted: true`) and then
   fetch `/api/docs` in the background. A successful fetch refreshes document
   names and the switcher; a failed fetch leaves the local copy editable and
   shows a toast.
4. With no cache at all, the API is required; failure shows the retry screen.

`ErrorBoundary.tsx` wraps the app so a render failure shows a recoverable panel
instead of a blank page. It reminds the user that the local copy is still in the
browser.

## 5. Server

### 5.1 HTTP

| Method | Path               | Purpose                                      |
| ------ | ------------------ | -------------------------------------------- |
| GET    | `/api/health`      | Uptime, doc count, rooms, clients, DB path   |
| GET    | `/api/docs`        | Document list, newest first                  |
| POST   | `/api/docs`        | Create a document (`{ name? }`)              |
| GET    | `/api/docs/:id`    | Load metadata plus replayed `DocState`       |
| PATCH  | `/api/docs/:id`    | Rename (`{ name }`)                          |

The server also serves the Vite build from `dist/web` with an SPA fallback. Every
response gets security headers (`nosniff`, `referrer-policy`, `x-frame-options`,
`permissions-policy`, and a CSP that allows only same-origin scripts with inline
styles for React). API CORS is **scoped**, not `*`: same-origin, loopback hosts,
and origins listed in `APERTURE_ALLOWED_ORIGINS` are allowed; other origins get a
403. Non-browser clients that omit `Origin` keep working.

### 5.2 Websocket upgrade

Before handing the socket to `ws`, the server checks:

- the `Origin` passes the same allow-list used by the API;
- the path is `/ws`;
- `doc` and `replica` match a conservative id pattern;
- the document exists.

The `ws` server caps frames at 512 KiB. Invalid requests get a plain HTTP error
and the socket is destroyed. Valid ones go through `wss.handleUpgrade` and
`joinDocument`.

### 5.3 Rooms and op flow

`server/rooms.ts` keeps one in-memory `Room` per open document:

```ts
type Room = {
  doc: DocMeta
  state: DocState
  seq: number
  maxClock: number
  clients: Map<replica, Client>
  snapshotTimer: NodeJS.Timeout | null
}
```

Cold start: `loadDocument` reads the latest snapshot, then replays ops with
`seq > snapshot.seq`. It only adopts `snapshot.seq` when the parsed snapshot has
a valid `shapes` map; otherwise it replays from zero.

On `op`:

1. Refill the client's token bucket (300 ops/sec sustained, 600 burst).
2. `sanitizeOp` validates the doc, replica, op id, clock, shape id, kind, and
   every property (clamped coordinates, safe colors, capped text, valid z up to
   256 characters).
3. Reject clocks more than one million ticks ahead of `room.maxClock`. This
   bounds accidental/malicious clock inflation without changing Lamport ordering.
4. `appendOp(docId, seq + 1, op)` uses `INSERT OR IGNORE` against the unique op
   id. If the row already exists, the server only acks — this is a reconnect
   replay, not a new edit.
5. Otherwise advance `room.seq`, `room.maxClock`, and `room.state`, broadcast to
   every client (including the sender), and schedule a snapshot.
6. The sender sees its own op again; `handleRemoteOp` matches the replica id,
   removes it from `pending`, and advances the local clock/seq. This doubles as
   a delivery ack even before the batch ack.

Snapshots are debounced by 1.2 seconds. They are also flushed when the last
client leaves the room and on process shutdown. The op log remains the source of
truth: a snapshot is just a memoized prefix.

### 5.4 Presence, rate limits, liveness

- A client that reconnects with the same replica id replaces the old socket
  (`4001 replaced by a newer connection`).
- Presence messages are sanitized (cursor clamped to ±10,000,000, up to 200
  selection ids, name capped at 48 chars) and rebroadcast to peers.
- Invalid messages generate an error frame. More than 25 warnings closes the
  socket (`4008`).
- A 25-second heartbeat pings every client, marks it dead if no pong arrived, and
  terminates sockets with no activity for 60 seconds.

### 5.5 Seeding

`ensureWelcomeDoc` runs at boot. If the documents table is empty, it creates
"Welcome to Aperture" and appends six create ops in one transaction: a title, a
subtitle, three shapes, and a shortcut hint. The seed is ordinary ops, so it
replays, snapshots, and merges exactly like user content.

## 6. Wire protocol

Client → server:

```ts
| { type: 'op'; op: Op }
| { type: 'presence'; cursor: {x,y} | null; selection: string[]; name: string }
| { type: 'ping'; at: number }
```

Server → client:

```ts
| { type: 'init'; doc; state; seq; you: Peer; peers: Peer[]; serverTime }
| { type: 'op'; seq: number; op: Op }
| { type: 'presence'; peer: Peer }
| { type: 'leave'; replica: string }
| { type: 'ack'; opIds: string[] }
| { type: 'pong'; at: number }
| { type: 'error'; message: string; fatal?: boolean }
```

`init` is the only message that replaces document state. `op` is always
incremental. Presence never touches the document.

## 7. Rendering and input

### 7.1 Renderer

`web/src/canvas/renderer.ts` draws a single canvas:

1. Clear with the editor background.
2. Dot grid in screen space, snapped to the camera.
3. Shapes in back-to-front order: rounded rects, ellipses, and text with wrapping.
   Shapes outside the computed world-space viewport are skipped, and wrapped
   text is memoized in a 600-entry keyed by font size, width, and text.
4. Peer cursors and soft selection outlines from presence.
5. Local selection outlines, 8 handles, marquee, and draw previews.
6. The text editor is a DOM `<textarea>` overlaid at the shape's screen bounds.

The canvas is DPR-aware (capped at 2.5) and resized through a `ResizeObserver`.
The render loop is a single `requestAnimationFrame` coalescer driven by store
subscriptions, not a permanent game loop.

### 7.2 Interaction state machine

`CanvasStage.tsx` keeps a mutable interaction object in a ref:

```
idle
 ├─ pointerdown on handle      → resize
 ├─ pointerdown on shape       → move (selection first)
 ├─ pointerdown on empty       → marquee
 ├─ pointerdown with tool      → draw
 └─ middle/space/hand          → pan
```

Details that matter:

- Pointer capture keeps drags alive outside the canvas. Synthetic pointers that
  cannot be captured still work because move/up events bubble.
- A move only becomes an undo entry after crossing a 2 px screen-space threshold;
  resizes use 1 px. The baseline is captured before the drag.
- A click with a shape tool that does not drag creates a default-size shape.
- Shift on a corner handle constrains the aspect ratio.
- Marquee selection uses bounds intersection, not containment.
- Text editing is a controlled overlay; blur commits, Escape cancels, Ctrl/Cmd+Enter
  commits. A brand-new text shape is deleted if it is cancelled without content.
- Wheel pans; Ctrl/Cmd+wheel zooms around the pointer. Shift+wheel maps vertical
  delta to horizontal pan.
- Keyboard handlers ignore events from inputs, textareas, selects, and
  contenteditable nodes.

### 7.3 Accessibility

The canvas is a focusable `application` with a label, a description of the
shortcuts, and a polite live region announcing object/selection counts. Tool and
icon buttons have explicit names and shortcut metadata; the document switcher is
a labelled dialog with focus moved into it and Escape returning focus to the
title button. The inspector name field is labelled. The store's focused
selectors prevent purely visual updates from churning these controls.

## 8. Failure modes

| Failure                         | Behavior                                                        |
| ------------------------------- | --------------------------------------------------------------- |
| Network drop                    | Status goes offline, socket closes, ops queue and persist; reconnects with backoff. |
| Refresh while offline           | IndexedDB snapshot + outbox boot the app locally; queued ops replay on reconnect. |
| Reconnect after ambiguous send  | Pending ops replay; unique op id dedupes; server acks duplicates. |
| Duplicate op                    | Reducer no-ops; server acks without rebroadcast.                 |
| Concurrent move and recolor     | Both survive (different registers).                              |
| Concurrent recolor              | Lamport + replica tie-break picks one deterministically.         |
| Delete vs undo                  | Newer create restores; stale delete is ignored.                  |
| Malformed op                    | Sanitizer rejects; client gets an error; repeated abuse closes.  |
| Disallowed origin               | API returns 403; websocket upgrade returns 403.                  |
| Dead socket                     | Heartbeat pings; no pong and 60 s idle → terminate.              |
| Corrupt op row                  | Replay skips it rather than refusing to open the document.       |
| Crash after append, before snap | Log replays from the last snapshot; accepted ops are durable.    |

## 9. Testing strategy

`tests/crdt.test.ts` focuses on the invariants that are hard to see in the UI:

- total version order;
- per-property merge;
- LWW tie-break;
- tombstone behavior, including the stale-delete guard;
- restore/undo;
- duplicate application;
- convergence across causally valid permutations;
- 200 sequential fractional inserts in both directions and between neighbours;
- stable z-order sorting.

`tests/server.test.ts` starts the real server on an ephemeral port with a
temporary SQLite database and checks health/security headers, scoped CORS,
websocket `init`, op durability and fan-out, presence exchange, duplicate
dedupe/ack, absurd-clock rejection, and origin rejection.

The UI and protocol were also exercised through a real browser: draw, text edit,
undo/redo, a second tab, presence, websocket fan-out, refresh persistence, an
offline reload backed by IndexedDB, an offline queued edit, and outbox replay on
reconnect.

## 10. Next steps

The natural progression from this slice:

1. **Service worker** for the production bundle, so a true cold start works with
   no server process at all. The document cache and outbox are already in place.
2. **Causal buffering** for out-of-order creates, or a full op-based CRDT with
   per-shape operation sets.
3. **Auth and ACLs**: signed share tokens, read-only links, per-user identity.
4. **Presence polish**: live name labels in the canvas, follow mode, server-side
   avatar assignment.
5. **Richer geometry**: groups/frames, rotation, paths, images, snapping, and
   multi-handle transforms.
6. **Scale**: move rooms behind a shared log or partition by document, and keep
   snapshots off the hot path.
7. **Renderer**: retained scene graph + WebGL for large documents, while keeping
   the CRDT and store unchanged.
