import type {
  ClientMessage,
  ConnectionStatus,
  InitMessage,
  Op,
  Peer,
  ServerMessage,
} from '../../../shared/types.ts'

export type ConnectionHandlers = {
  onStatus: (status: ConnectionStatus, note: string) => void
  onInit: (message: InitMessage) => void
  onOp: (seq: number, op: Op) => void
  onPresence: (peer: Peer) => void
  onLeave: (replica: string) => void
  onAck: (opIds: string[]) => void
  onError: (message: string, fatal: boolean) => void
  getPending: () => Op[]
  getPresence: () => { cursor: { x: number; y: number } | null; selection: string[]; name: string }
}

/**
 * Websocket transport with reconnect, presence heartbeat and offline queue.
 *
 * The socket is deliberately dumb: it never mutates document state. Pending
 * ops live in the store and are replayed after every init, which makes
 * reconnects safe even when the disconnect happened mid-flight.
 */
export class Connection {
  private docId: string
  private replica: string
  private handlers: ConnectionHandlers
  private socket: WebSocket | null = null
  private closed = false
  private attempt = 0
  private retryTimer: number | null = null
  private presenceTimer: number | null = null
  private initialized = false

  constructor(docId: string, replica: string, handlers: ConnectionHandlers) {
    this.docId = docId
    this.replica = replica
    this.handlers = handlers

    window.addEventListener('online', this.handleOnline)
    window.addEventListener('offline', this.handleOffline)
    document.addEventListener('visibilitychange', this.handleVisibility)
  }

  connect(): void {
    if (this.closed) return
    this.clearRetry()

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.handlers.onStatus('offline', 'Offline — changes are queued')
      return
    }

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = new URL(`${protocol}//${location.host}/ws`)
    url.searchParams.set('doc', this.docId)
    url.searchParams.set('replica', this.replica)
    url.searchParams.set('name', this.handlers.getPresence().name)

    this.handlers.onStatus(
      'connecting',
      this.attempt === 0 ? 'Connecting…' : `Reconnecting… (${this.attempt + 1})`,
    )

    let socket: WebSocket
    try {
      socket = new WebSocket(url)
    } catch {
      this.scheduleReconnect()
      return
    }
    this.socket = socket

    socket.onopen = () => {
      this.attempt = 0
      this.startPresenceHeartbeat()
    }

    socket.onmessage = (event) => {
      let message: ServerMessage
      try {
        message = JSON.parse(String(event.data)) as ServerMessage
      } catch {
        return
      }
      this.receive(message)
    }

    socket.onclose = () => {
      this.stopPresenceHeartbeat()
      if (this.socket === socket) this.socket = null
      if (this.closed) return
      const offline = typeof navigator !== 'undefined' && !navigator.onLine
      this.handlers.onStatus('offline', offline ? 'Offline — changes are queued' : 'Reconnecting…')
      this.scheduleReconnect()
    }

    socket.onerror = () => {
      // onclose always follows; keep this quiet to avoid duplicate toasts.
    }
  }

  private receive(message: ServerMessage): void {
    switch (message.type) {
      case 'init': {
        this.initialized = true
        this.handlers.onStatus('online', 'Live')
        this.handlers.onInit(message)
        this.sendPresence()
        // Replay everything the server may not have seen.
        for (const op of this.handlers.getPending()) this.sendOp(op)
        break
      }
      case 'op':
        this.handlers.onOp(message.seq, message.op)
        break
      case 'presence':
        this.handlers.onPresence(message.peer)
        break
      case 'leave':
        this.handlers.onLeave(message.replica)
        break
      case 'ack':
        this.handlers.onAck(message.opIds)
        break
      case 'pong':
        break
      case 'error':
        this.handlers.onError(message.message, Boolean(message.fatal))
        break
    }
  }

  sendOp(op: Op): void {
    if (!this.open()) return
    this.send({ type: 'op', op })
  }

  sendPresence(): void {
    if (!this.open()) return
    const presence = this.handlers.getPresence()
    this.send({
      type: 'presence',
      cursor: presence.cursor,
      selection: presence.selection,
      name: presence.name,
    })
  }

  private send(message: ClientMessage): void {
    if (!this.open()) return
    try {
      this.socket!.send(JSON.stringify(message))
    } catch {
      // The close handler will schedule a reconnect.
    }
  }

  private open(): boolean {
    return !!this.socket && this.socket.readyState === WebSocket.OPEN
  }

  private scheduleReconnect(): void {
    if (this.closed || this.retryTimer !== null) return
    const base = Math.min(10_000, 500 * 2 ** this.attempt)
    const delay = base + Math.random() * 300
    this.attempt++
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null
      this.connect()
    }, delay)
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private startPresenceHeartbeat(): void {
    this.stopPresenceHeartbeat()
    this.presenceTimer = window.setInterval(() => this.sendPresence(), 4000)
  }

  private stopPresenceHeartbeat(): void {
    if (this.presenceTimer !== null) {
      window.clearInterval(this.presenceTimer)
      this.presenceTimer = null
    }
  }

  private handleOnline = (): void => {
    if (this.closed) return
    if (!this.open()) {
      this.attempt = 0
      this.clearRetry()
      this.connect()
    }
  }

  private handleOffline = (): void => {
    if (this.closed) return
    this.handlers.onStatus('offline', 'Offline — changes are queued')
    // A socket can stay half-open across a network change. Closing it forces
    // the close handler to schedule a fresh handshake once we are online.
    try {
      this.socket?.close()
    } catch {
      // ignore
    }
  }

  private handleVisibility = (): void => {
    if (this.closed || document.visibilityState !== 'visible') return
    if (!this.open()) {
      this.attempt = 0
      this.clearRetry()
      this.connect()
    }
  }

  close(): void {
    this.closed = true
    this.clearRetry()
    this.stopPresenceHeartbeat()
    window.removeEventListener('online', this.handleOnline)
    window.removeEventListener('offline', this.handleOffline)
    document.removeEventListener('visibilitychange', this.handleVisibility)
    try {
      this.socket?.close(1000, 'page closing')
    } catch {
      // ignore
    }
    this.socket = null
  }

  isInitialized(): boolean {
    return this.initialized
  }
}
