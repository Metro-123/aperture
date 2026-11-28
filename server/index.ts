import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import type { RawData, WebSocket } from 'ws'
import type { DocMeta } from '../shared/types.ts'
import { safeId } from '../shared/sanitize.ts'
import * as store from './db.ts'
import * as rooms from './rooms.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const WEB_DIST = join(ROOT, 'dist', 'web')
const PORT = Number(process.env.PORT ?? 8787)
const HOST = process.env.HOST ?? '127.0.0.1'
const EXTRA_ORIGINS = new Set(
  (process.env.APERTURE_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
)

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/**
 * Browsers always send Origin on a websocket handshake and on cross-origin
 * API writes. Allow same-origin, loopback development, and explicit opt-ins;
 * everything else is rejected. Non-browser clients that send no Origin still
 * work, which keeps the CLI/integration tests simple.
 */
function originAllowed(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true
  if (EXTRA_ORIGINS.has(origin)) return true
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (host && parsed.host === host) return true
  return LOCAL_HOSTS.has(parsed.hostname)
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'same-origin')
  res.setHeader('x-frame-options', 'DENY')
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()')
  res.setHeader(
    'content-security-policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "font-src 'self'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  )
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

function log(...args: unknown[]): void {
  console.log('[aperture]', ...args)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(data),
  })
  res.end(data)
}

function sendText(res: ServerResponse, status: number, body: string, type: string): void {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readJson(req: IncomingMessage, limit = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += buf.length
    if (size > limit) throw new Error('payload too large')
    chunks.push(buf)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('invalid JSON body')
  }
}

async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const path = url.pathname
  const method = req.method ?? 'GET'
  const origin = req.headers.origin
  const allowed = originAllowed(origin, req.headers.host)

  if (origin && allowed) {
    res.setHeader('access-control-allow-origin', origin)
    res.setHeader('vary', 'Origin')
  }
  if (!allowed) {
    sendJson(res, 403, { error: 'origin not allowed' })
    return
  }

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '86400',
    })
    res.end()
    return
  }

  if (method === 'GET' && path === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      uptime: Math.round(process.uptime()),
      docs: store.listDocs().length,
      ...rooms.stats(),
      db: store.dbPath(),
      node: process.version,
    })
    return
  }

  if (path === '/api/docs' && method === 'GET') {
    sendJson(res, 200, { docs: store.listDocs() })
    return
  }

  if (path === '/api/docs' && method === 'POST') {
    let body: unknown = {}
    try {
      body = await readJson(req)
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message })
      return
    }
    const name = body && typeof body === 'object' ? (body as Record<string, unknown>).name : null
    const doc = store.createDoc(typeof name === 'string' ? name : undefined)
    sendJson(res, 201, { doc })
    return
  }

  const match = /^\/api\/docs\/([^/]+)$/.exec(path)
  if (match) {
    const id = decodeURIComponent(match[1])
    if (!safeId(id)) {
      sendJson(res, 400, { error: 'invalid document id' })
      return
    }

    if (method === 'GET') {
      const loaded = store.loadDocument(id)
      if (!loaded) {
        sendJson(res, 404, { error: 'document not found' })
        return
      }
      sendJson(res, 200, loaded)
      return
    }

    if (method === 'PATCH') {
      let body: unknown = {}
      try {
        body = await readJson(req)
      } catch (err) {
        sendJson(res, 400, { error: (err as Error).message })
        return
      }
      const name = body && typeof body === 'object' ? (body as Record<string, unknown>).name : null
      if (typeof name !== 'string') {
        sendJson(res, 400, { error: 'name is required' })
        return
      }
      const doc = store.renameDoc(id, name)
      if (!doc) {
        sendJson(res, 404, { error: 'document not found' })
        return
      }
      sendJson(res, 200, { doc })
      return
    }
  }

  sendJson(res, 404, { error: 'not found' })
}

const DEV_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Aperture</title>
<style>
  body{background:#0b0d11;color:#e9edf5;font:16px/1.6 ui-sans-serif,system-ui;
  display:grid;place-items:center;min-height:100vh;margin:0}
  main{max-width:640px;padding:32px}
  code{background:#171b23;padding:2px 6px;border-radius:6px}
  a{color:#7c9cff}
</style></head>
<body><main>
<h1>Aperture server is running.</h1>
<p>The browser client is served by Vite in development.</p>
<p>Run <code>npm run dev</code> and open <a href="http://localhost:5173">http://localhost:5173</a>.</p>
<p>For a production bundle run <code>npm run build</code> then <code>npm start</code>.</p>
</main></body></html>`

async function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (!existsSync(WEB_DIST)) {
    sendText(res, 200, DEV_PAGE, 'text/html; charset=utf-8')
    return
  }

  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    sendJson(res, 400, { error: 'bad path' })
    return
  }

  if (pathname.endsWith('/')) pathname += 'index.html'
  const target = resolve(WEB_DIST, '.' + pathname)
  if (target !== WEB_DIST && !target.startsWith(WEB_DIST + sep)) {
    sendJson(res, 403, { error: 'forbidden' })
    return
  }

  try {
    const info = await stat(target)
    if (!info.isFile()) throw new Error('not a file')
    const data = await readFile(target)
    const ext = extname(target).toLowerCase()
    const immutable = pathname.startsWith('/assets/')
    res.writeHead(200, {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'content-length': data.length,
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    })
    res.end(data)
  } catch {
    // SPA fallback for client-side routes.
    try {
      const data = await readFile(join(WEB_DIST, 'index.html'))
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': data.length,
        'cache-control': 'no-cache',
      })
      res.end(data)
    } catch {
      sendJson(res, 404, { error: 'not found' })
    }
  }
}

const server = createServer((req, res) => {
  setSecurityHeaders(res)
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)

  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((err) => {
      log('api error:', err)
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' })
    })
    return
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'method not allowed' })
    return
  }

  serveStatic(req, res, url).catch((err) => {
    log('static error:', err)
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' })
  })
})

const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, clientTracking: true })

function rejectUpgrade(socket: import('node:stream').Duplex, status: string): void {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
  socket.destroy()
}

function rawToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function onConnection(ws: WebSocket, docId: string, replica: string, name: string): void {
  const ok = rooms.joinDocument(ws, docId, replica, name)
  if (!ok) {
    ws.close(4404, 'document not found')
    return
  }

  ws.on('pong', () => rooms.markAlive(docId, replica))
  ws.on('message', (data) => rooms.handleMessage(rawToString(data), docId, replica, ws))
  ws.on('close', () => rooms.leaveDocument(docId, replica, ws))
  ws.on('error', (err) => log('socket error:', err.message))
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  if (!originAllowed(req.headers.origin, req.headers.host)) {
    rejectUpgrade(socket, '403 Forbidden')
    return
  }
  if (url.pathname !== '/ws') {
    rejectUpgrade(socket, '404 Not Found')
    return
  }

  const docId = url.searchParams.get('doc') ?? ''
  const replica = url.searchParams.get('replica') ?? ''
  const name = url.searchParams.get('name') ?? ''

  if (!safeId(docId) || !safeId(replica)) {
    rejectUpgrade(socket, '400 Bad Request')
    return
  }
  if (!store.getDoc(docId)) {
    rejectUpgrade(socket, '404 Not Found')
    return
  }

  wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, docId, replica, name))
})

const seeded = store.ensureWelcomeDoc()
if (seeded) log(`seeded "${seeded.name}" (${seeded.id})`)

rooms.startHeartbeat()

server.listen(PORT, HOST, () => {
  const address = server.address()
  const actualPort = address && typeof address === 'object' ? address.port : PORT
  log(`listening on http://${HOST}:${actualPort}`)
  log(`sqlite: ${store.dbPath()}`)
  if (existsSync(WEB_DIST)) log(`serving bundle from ${WEB_DIST}`)
  else log('no production bundle yet — run `npm run dev` for the Vite client')
})

let closing = false
function shutdown(signal: string): void {
  if (closing) return
  closing = true
  log(`shutting down (${signal})`)
  try {
    rooms.flushAll()
  } catch (err) {
    log('flush failed:', err)
  }
  wss.close()
  server.close(() => {
    store.closeDb()
    process.exit(0)
  })
  setTimeout(() => {
    store.closeDb()
    process.exit(0)
  }, 2000).unref?.()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))

export type { DocMeta }
