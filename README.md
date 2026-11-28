# Aperture

A local-first, realtime multiplayer vector canvas. Figma-lite, from scratch.

![Aperture editor](./docs/screenshot.png)

Aperture is an end-to-end vertical slice of a collaborative design tool: a
Canvas 2D editor, an op-based CRDT, a websocket sync server, and a SQLite-backed
op log that lets any document replay from history. Open the same link in two
tabs and draw together. Close the network and keep drawing — changes queue and
replay when the socket returns.

```
┌─────────────┐   ops + presence    ┌─────────────┐   append + snapshot   ┌──────────┐
│   Browser   │ ◄─────────────────► │  Node room  │ ◄───────────────────► │  SQLite  │
│ store + CRDT│      websocket      │ state + fan │      op log           │  op log  │
└─────────────┘                     └─────────────┘                       └──────────┘
```

## Quick start

Requirements: **Node 24** (uses the built-in `node:sqlite` and native
TypeScript type stripping). No Docker, Postgres, or Redis.

```powershell
cd aperture
npm install
npm run dev
```

Open <http://localhost:5173>. The server listens on
<http://127.0.0.1:8787> and Vite proxies `/api` and `/ws` to it.

To try multiplayer, open the same URL in a second tab. Presence avatars, cursor
labels, and every edit sync over the websocket. Refresh the page: the document
replays from SQLite.

Production mode:

```powershell
npm run build
npm start
# serves dist/web and the API on http://127.0.0.1:8787
```

## What is in the slice

**Editor**

- Rectangle, ellipse, and text tools; drag to draw, click to place a default-size shape.
- Select, marquee select, move, 8-handle resize (Shift keeps aspect ratio).
- Multi-select with Shift; duplicate, delete, bring to front, send to back.
- Double-click a text shape to edit it in place; double-click empty canvas to add text.
- Pan (space/drag, middle mouse, wheel, trackpad) and zoom (Ctrl/Cmd+wheel, controls, pinch).
- Fit to content, reset zoom, live zoom readout.
- Canvas 2D renderer with dot grid, selection outlines, resize handles, peer cursors,
  peer selections, marquee, draw previews, and shape shadows.
- Dark inspector for position/size, fill palette + custom color, opacity,
  corner radius, font size, layer order, duplicate and delete.
- Undo/redo with transaction-level entries (a drag is one entry, not one per frame).
- Keyboard-first flow: `V H R O T`, `Ctrl/Cmd+Z`, `Shift+Ctrl/Cmd+Z`, `Ctrl/Cmd+D`,
  `Ctrl/Cmd+A`, `Ctrl/Cmd+C/V`, `Delete`, `Shift+1`, `Shift+0`.
- Document switcher, rename, new canvas, share-link copy, and seeded welcome canvas.

**Collaboration and durability**

- Op-based CRDT with per-property LWW registers, Lamport clocks, and replica-id tie-breaks.
- Fractional-index z-order so reordering never rewrites sibling shapes.
- Optimistic local edits; every op is applied immediately, then sent.
- IndexedDB cache of the last document snapshot, document list, and pending outbox.
  A refresh while offline boots from the local cache and replays the outbox when
  the socket returns.
- Live drag/resize/text/color updates are coalesced into ~45 ms batches without
  losing optimistic feedback or undo history.
- Reconnect with exponential backoff, presence heartbeat, cursor sharing, and peer
  selection highlighting. A half-open socket is closed on `offline` so the next
  `online` event can establish a fresh handshake.
- Append-only op log in SQLite with a unique op id for idempotent replay, plus
  debounced document snapshots for fast cold starts.
- Server validation and clamping of every op, Lamport clock sanity checks,
  per-connection token-bucket rate limits, a 512 KiB websocket frame limit, scoped
  CORS/origin checks, security headers, and a heartbeat that reaps dead sockets.
- Viewport culling and a bounded text-layout cache keep the Canvas 2D hot path
  cheap; focused store selectors keep camera/presence changes from re-rendering
  every panel.

## Try these

1. Draw a rectangle in tab A and watch it appear in tab B.
2. Move a shape in tab B and drag-resize it; both tabs converge.
3. Open DevTools → Network → set **Offline**, draw two shapes, and refresh. The
   local snapshot and outbox survive the reload; the status pill shows
   `Offline · N queued`. Go back online and the queued ops replay, then `Live`.
4. Refresh while connected. The server op log replays and the shapes return.
5. Select a shape and try `Ctrl/Cmd+D`, `Ctrl/Cmd+Z`, `Shift+Ctrl/Cmd+Z`, the
   layer buttons in the inspector, and `Shift+1` to fit.

## Scripts

| Script              | What it does                                                     |
| ------------------- | ---------------------------------------------------------------- |
| `npm run dev`       | Starts the Node server (`--watch`) and Vite on port 5173 together |
| `npm run dev:server`| Server only, on port 8787                                        |
| `npm run dev:web`   | Vite only (expects the API on 8787)                              |
| `npm run build`     | Bundles the client into `dist/web` (run `typecheck` separately)   |
| `npm start`         | Serves `dist/web` + API + websocket on port 8787                 |
| `npm run typecheck` | `tsc --noEmit` across client, server, shared, and tests          |
| `npm test`          | CRDT, fractional-index, and server integration tests             |

## Project layout

```
aperture/
├─ shared/              # Code shared verbatim by browser and server
│  ├─ types.ts          # Domain + wire protocol types
│  ├─ crdt.ts           # applyOp reducer, LWW, tombstones, sorting
│  ├─ order.ts          # Fractional indexing for z-order
│  ├─ geometry.ts       # Hit testing, bounds, intersections
│  ├─ sanitize.ts       # Op/presence validation for the server
│  └─ ids.ts            # Ids, peer colors, palette, names
├─ server/
│  ├─ index.ts          # HTTP API, websocket upgrade, static files
│  ├─ rooms.ts          # Rooms, fan-out, presence, rate limits, heartbeat
│  ├─ db.ts             # SQLite schema, op append, replay, snapshots, seeding
│  └─ seed.ts           # First-run welcome document
├─ web/
│  └─ src/
│     ├─ app/           # Boot flow, layout, CSS
│     ├─ canvas/        # CanvasStage input machine, renderer, handles
│     ├─ net/           # Websocket transport + reconnect
│     ├─ store/         # External store, IndexedDB cache/outbox, undo, presence
│     └─ ui/            # Top bar, tool rail, inspector, doc menu, icons
├─ tests/               # CRDT, fractional index, and server integration tests
├─ scripts/dev.mjs      # Runs server and Vite with prefixed output
└─ data/                # SQLite database (created on first run)
```

## Configuration

| Variable         | Default              | Purpose                                      |
| ---------------- | -------------------- | -------------------------------------------- |
| `PORT`           | `8787`               | HTTP + websocket port                        |
| `HOST`           | `127.0.0.1`          | Bind address                                 |
| `APERTURE_DATA`  | `./data`             | Directory for the SQLite file                |
| `APERTURE_DB`    | `./data/aperture.db` | Explicit database path                       |
| `APERTURE_ALLOWED_ORIGINS` | (empty)    | Comma-separated extra CORS/WS origins        |

Reset the demo at any time: stop the server, delete `data/aperture.db*`, and
start again. The first launch recreates the "Welcome to Aperture" document.

## Tests

`npm test` exercises the parts that are easy to get subtly wrong:

- Lamport ordering and replica tie-breaks.
- Concurrent updates to different properties both surviving.
- LWW on the same property.
- Tombstones not being resurrected by stale updates.
- Stale deletes not killing a newer undo/restore.
- Idempotent op application and order-independent convergence under causal delivery.
- Inserting 200 keys in both directions and between arbitrary neighbours.
- Stable z-order sorting.
- Server integration: health/security headers, scoped CORS, websocket `init`,
  op durability and fan-out, duplicate dedupe/ack, presence, clock rejection,
  and origin rejection.

## Design notes and limits

- **Local-first with a bounded offline window.** The last snapshot and pending
  outbox are cached in IndexedDB, so offline refreshes and queued edits survive.
  There is no service worker, so a production cold start still needs the server
  to serve the app bundle; the cache only takes over once the app loads.
- **Causal delivery is assumed.** The server's append-only log orders ops, so an
  update always follows the create it refers to. Concurrent updates/deletes are
  commutative; updates that arrive before their create are dropped.
- **No auth or per-document ACLs.** It is a local demo server. Anyone with the URL
  can edit. Share links are plain `?doc=` URLs.
- **One process, one SQLite file.** Rooms are in memory and loaded from the log on
  demand. Horizontal scaling would need a shared log or sticky rooms; the CRDT
  already provides the merge semantics.
- **Canvas 2D, not WebGL.** Fine for the slice; a renderer swap is isolated behind
  `web/src/canvas/renderer.ts`.
- **Text is plain text**, not rich text. Font metrics use the UI font; the editor
  overlay and canvas use the same family so editing feels close to WYSIWYG.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design.
