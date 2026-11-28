import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import type { Op, ServerMessage } from '../shared/types.ts'
import { maxClock } from '../shared/crdt.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

type Message = ServerMessage

class TestClient {
  readonly ws: WebSocket
  private messages: Message[] = []
  private waiters: Array<{
    type: ServerMessage['type']
    resolve: (message: Message) => void
    reject: (error: Error) => void
    timer: NodeJS.Timeout
  }> = []

  constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (data) => {
      let message: Message
      try {
        message = JSON.parse(String(data)) as Message
      } catch {
        return
      }
      const waiterIndex = this.waiters.findIndex((waiter) => waiter.type === message.type)
      if (waiterIndex >= 0) {
        const [waiter] = this.waiters.splice(waiterIndex, 1)
        clearTimeout(waiter.timer)
        waiter.resolve(message)
      } else {
        this.messages.push(message)
      }
    })
  }

  static async connect(url: string): Promise<TestClient> {
    const ws = new WebSocket(url)
    const client = new TestClient(ws)
    await once(ws, 'open')
    return client
  }

  waitFor<T extends ServerMessage['type']>(
    type: T,
    timeoutMs = 4000,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const index = this.messages.findIndex((message) => message.type === type)
    if (index >= 0) {
      const [message] = this.messages.splice(index, 1)
      return Promise.resolve(message as Extract<ServerMessage, { type: T }>)
    }
    return new Promise<Extract<ServerMessage, { type: T }>>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer)
        if (index >= 0) this.waiters.splice(index, 1)
        rejectPromise(new Error(`timed out waiting for ${type}`))
      }, timeoutMs)
      this.waiters.push({
        type,
        resolve: resolvePromise as (message: Message) => void,
        reject: rejectPromise,
        timer,
      })
    })
  }

  close(): void {
    this.ws.close()
  }
}

type Server = {
  child: ChildProcess
  port: number
  dataDir: string
  url: string
}

async function startServer(): Promise<Server> {
  const dataDir = await mkdtemp(join(tmpdir(), 'aperture-test-'))
  const child = spawn(process.execPath, ['server/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: '0',
      HOST: '127.0.0.1',
      APERTURE_DATA: dataDir,
      APERTURE_DB: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const port = await new Promise<number>((resolvePromise, rejectPromise) => {
    let output = ''
    const timer = setTimeout(() => {
      rejectPromise(new Error(`server did not start:\n${output}`))
    }, 15_000)
    const collect = (chunk: Buffer) => {
      output += chunk.toString()
      const match = /listening on http:\/\/[^:]+:(\d+)/.exec(output)
      if (!match) return
      clearTimeout(timer)
      resolvePromise(Number(match[1]))
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    child.once('exit', (code) => {
      clearTimeout(timer)
      rejectPromise(new Error(`server exited with ${code}:\n${output}`))
    })
  })

  const url = `http://127.0.0.1:${port}`
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const response = await fetch(`${url}/api/health`)
      if (response.ok) return { child, port, dataDir, url }
    } catch {
      // not accepting yet
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
  }
  throw new Error('health endpoint never became ready')
}

async function stopServer(server: Server): Promise<void> {
  if (server.child.exitCode === null) {
    server.child.kill('SIGTERM')
    await Promise.race([
      once(server.child, 'exit'),
      new Promise((resolvePromise) => setTimeout(resolvePromise, 3000)),
    ])
  }
  await rm(server.dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

test('websocket sync, persistence, presence and hardening', { timeout: 30_000 }, async (t) => {
  const server = await startServer()
  t.after(() => stopServer(server))

  const health = await fetch(`${server.url}/api/health`)
  assert.equal(health.status, 200)
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff')
  assert.match(health.headers.get('content-security-policy') ?? '', /default-src 'self'/)

  const denied = await fetch(`${server.url}/api/health`, {
    headers: { origin: 'https://evil.example' },
  })
  assert.equal(denied.status, 403)

  const docsResponse = await fetch(`${server.url}/api/docs`)
  const { docs } = (await docsResponse.json()) as { docs: Array<{ id: string; name: string }> }
  assert.ok(docs.length >= 1)
  const doc = docs[0]

  const wsBase = `ws://127.0.0.1:${server.port}/ws?doc=${doc.id}`
  const alice = await TestClient.connect(`${wsBase}&replica=test_alice&name=Alice`)
  const init = await alice.waitFor('init')
  assert.equal(init.doc.id, doc.id)
  assert.ok(init.seq >= 1)

  const shape = Object.values(init.state.shapes).find((item) => !item.deleted)
  assert.ok(shape)

  const clock = maxClock(init.state) + 1
  const op: Op = {
    id: 'op_test_update_shape',
    doc: doc.id,
    replica: 'test_alice',
    clock,
    type: 'update',
    shapeId: shape.id,
    patch: { x: shape.props.x + 17 },
  }
  alice.ws.send(JSON.stringify({ type: 'op', op }))
  const echoed = await alice.waitFor('op')
  assert.equal(echoed.op.id, op.id)
  assert.equal(echoed.seq, init.seq + 1)

  const loaded = (await (await fetch(`${server.url}/api/docs/${doc.id}`)).json()) as {
    state: typeof init.state
  }
  assert.equal(loaded.state.shapes[shape.id].props.x, shape.props.x + 17)

  const bob = await TestClient.connect(`${wsBase}&replica=test_bob&name=Bob`)
  const bobInit = await bob.waitFor('init')
  assert.equal(bobInit.state.shapes[shape.id].props.x, shape.props.x + 17)
  assert.ok(bobInit.peers.some((peer) => peer.replica === 'test_alice'))
  const presence = await alice.waitFor('presence')
  assert.equal(presence.peer.replica, 'test_bob')

  alice.ws.send(JSON.stringify({ type: 'op', op }))
  const ack = await alice.waitFor('ack')
  assert.deepEqual(ack.opIds, [op.id])

  const absurdClock = maxClock(bobInit.state) + 10_000_000
  alice.ws.send(
    JSON.stringify({
      type: 'op',
      op: { ...op, id: 'op_test_absurd_clock', clock: absurdClock } satisfies Op,
    }),
  )
  const warning = await alice.waitFor('error')
  assert.match(String(warning.message), /clock too far ahead/)

  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      rejectPromise(error)
    }
    const bad = new WebSocket(`${wsBase}&replica=test_eve&name=Eve`, {
      origin: 'https://evil.example',
    })
    bad.on('open', () => fail(new Error('evil origin was accepted')))
    bad.on('unexpected-response', (_request, response) => {
      if (settled) return
      settled = true
      assert.equal(response.statusCode, 403)
      response.resume()
      resolvePromise()
    })
    bad.on('error', (error) => {
      if (/403|Unexpected server response/.test(error.message)) {
        if (settled) return
        settled = true
        resolvePromise()
      } else {
        fail(error)
      }
    })
  })

  alice.close()
  bob.close()
})
