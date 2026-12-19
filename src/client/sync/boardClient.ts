// Owns the socket and the state. Framework-free, so integration tests drive this exact code from Node.
import type { ClientMessage, Op, Patch } from '../../shared/schema';
import { CLOSE_SESSION_ENDED, type ServerMessage } from '../../shared/types';
import { applyEvent, applyResult, applySnapshot, initialState, isSaving, type BoardState } from './store';

export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onopen: ((event: unknown) => void) | null;
}

export interface BoardClientOptions {
  userId: number;
  connect: () => SocketLike;
  onSessionEnded?: () => void;
  /** Called after an unexpected disconnect, e.g. to check whether the session is still valid. */
  onDisconnect?: () => void;
  retryDelayMs?: (attempt: number) => number;
}

const OPEN = 1;
const PING_MS = 10_000;
const SILENCE_LIMIT_MS = 25_000;

/** Exponential backoff with jitter, so clients dropped together do not all return together. */
export const backoffMs = (attempt: number) => Math.min(8000, 500 * 2 ** attempt) * (0.5 + Math.random() / 2);

export class BoardClient {
  private state: BoardState = initialState;
  private listeners = new Set<() => void>();
  private socket: SocketLike | null = null;
  private attempt = 0;
  private viewing: string | null = null;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private pingTimer?: ReturnType<typeof setInterval>;
  private lastHeard = 0;
  private stopped = true;

  constructor(private options: BoardClientOptions) {}

  getState = (): BoardState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.drop();
  }

  /** Applies optimistically and sends; offline operations stay queued until the next sync. */
  submit(op: Op): void {
    this.set({ pending: [...this.state.pending, op] });
    if (this.state.connection === 'live') this.send({ kind: 'op', op });
  }

  update(incidentId: string, patch: Patch): void {
    const incident = this.state.incidents[incidentId];
    if (!incident || isSaving(this.state, incidentId)) return;
    this.submit({
      type: 'incident.update',
      opId: crypto.randomUUID(),
      incidentId,
      baseVersion: incident.version,
      patch,
    });
  }

  view(incidentId: string | null): void {
    this.viewing = incidentId;
    if (this.state.connection === 'live') this.send({ kind: 'presence', viewing: incidentId });
  }

  dismiss(noticeId: string): void {
    this.set({ notices: this.state.notices.filter((n) => n.id !== noticeId) });
  }

  private open(): void {
    const socket = this.options.connect();
    this.socket = socket;
    this.set({ connection: 'connecting' });
    socket.onopen = () => {
      this.lastHeard = Date.now();
      this.send({ kind: 'hello', since: this.state.seq });
      this.pingTimer = setInterval(() => this.checkAlive(), PING_MS);
    };
    socket.onmessage = (e) => this.receive(JSON.parse(String(e.data)) as ServerMessage);
    socket.onerror = () => {}; // "close" always follows and carries the outcome
    socket.onclose = (e) => this.lost(e.code);
  }

  // A half-open connection may never fire "close", so silence has to be treated as a disconnect.
  private checkAlive(): void {
    if (Date.now() - this.lastHeard > SILENCE_LIMIT_MS) this.lost(1006);
    else this.send({ kind: 'ping' });
  }

  private drop(): void {
    clearInterval(this.pingTimer);
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    socket.onopen = socket.onmessage = socket.onclose = null;
    socket.close();
  }

  private lost(code: number): void {
    this.drop();
    if (this.stopped) return;
    this.set({ connection: 'offline', presence: [] });
    if (code === CLOSE_SESSION_ENDED) return this.options.onSessionEnded?.();
    this.options.onDisconnect?.();
    const delay = (this.options.retryDelayMs ?? backoffMs)(this.attempt++);
    this.retryTimer = setTimeout(() => this.open(), delay);
  }

  private receive(message: ServerMessage): void {
    this.lastHeard = Date.now();
    switch (message.kind) {
      case 'snapshot':
        this.set(applySnapshot(this.state, message));
        return this.synced();
      case 'replay':
        // A replay carries no user list; the one from the original snapshot still applies.
        this.set(message.events.reduce((s, e) => applyEvent(s, e, this.options.userId), this.state));
        return this.synced();
      case 'event':
        // A skipped sequence number means an event went missing: reconnect and replay from the last good one.
        if (this.state.seq !== null && message.event.seq > this.state.seq + 1) return this.lost(1006);
        return this.set(applyEvent(this.state, message.event, this.options.userId));
      case 'result':
        return this.set(applyResult(this.state, message.result));
      case 'presence':
        return this.set({ presence: message.users });
      case 'error':
        console.warn('server rejected a message:', message.message);
    }
  }

  private synced(): void {
    this.attempt = 0;
    this.set({ connection: 'live' });
    // Anything still unconfirmed is resent with its original opId; the server applies each at most once.
    for (const op of this.state.pending) this.send({ kind: 'op', op });
    if (this.viewing) this.send({ kind: 'presence', viewing: this.viewing });
  }

  private send(message: ClientMessage): void {
    if (this.socket?.readyState === OPEN) this.socket.send(JSON.stringify(message));
  }

  private set(patch: Partial<BoardState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}
