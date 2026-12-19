import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { clientMessageSchema, type ClientMessage } from '../shared/schema';
import { CLOSE_SESSION_ENDED, type BoardEvent, type Presence, type ServerMessage, type User } from '../shared/types';
import { hashToken, listUsers, readCookie, SESSION_COOKIE, sessionUser } from './auth';
import type { Db } from './db';
import { eventsSince, executeOp, latestSeq, listIncidents } from './incidents';
import { isSameOrigin } from './origin';

/** Beyond this many missed events a fresh snapshot is cheaper than replaying them. */
export const MAX_REPLAY = 500;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const HEARTBEAT_MS = 15_000;

interface Client {
  socket: WebSocket;
  tokenHash: string;
  user: User;
  viewing: string | null;
  /** Set by "hello"; before that the client has no base state to apply events to. */
  synced: boolean;
  alive: boolean;
}

export class Hub {
  private clients = new Set<Client>();
  private wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  private heartbeat = setInterval(() => this.sweep(), HEARTBEAT_MS);

  constructor(
    private db: Db,
    private secret: string,
  ) {}

  attach(server: Server): void {
    server.on('upgrade', (req, socket, head) => {
      const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      if (req.url !== '/ws') return refuse('404 Not Found');
      if (!isSameOrigin(req)) return refuse('403 Forbidden');
      const token = readCookie(req.headers.cookie, SESSION_COOKIE);
      const tokenHash = token && hashToken(token, this.secret);
      const user = tokenHash ? sessionUser(this.db, tokenHash) : null;
      if (!tokenHash || !user) return refuse('401 Unauthorized');
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, tokenHash, user));
    });
  }

  publish(event: BoardEvent): void {
    const frame = JSON.stringify({ kind: 'event', event } satisfies ServerMessage);
    for (const client of this.clients) if (client.synced) this.write(client, frame);
  }

  endSession(tokenHash: string): void {
    for (const client of this.clients) {
      if (client.tokenHash === tokenHash) client.socket.close(CLOSE_SESSION_ENDED, 'session ended');
    }
  }

  /** Drops every connection without a closing handshake, as a network failure would. */
  disconnectAll(): void {
    for (const client of this.clients) client.socket.terminate();
  }

  close(): void {
    clearInterval(this.heartbeat);
    this.disconnectAll();
    this.wss.close();
  }

  private accept(socket: WebSocket, tokenHash: string, user: User): void {
    const client: Client = { socket, tokenHash, user, viewing: null, synced: false, alive: true };
    this.clients.add(client);
    socket.on('pong', () => (client.alive = true));
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      this.clients.delete(client);
      this.publishPresence();
    });
    socket.on('message', (data) => {
      try {
        this.receive(client, data.toString());
      } catch (err) {
        console.error('websocket message failed', err);
        socket.close(1011, 'server error');
      }
    });
  }

  private receive(client: Client, raw: string): void {
    // The upgrade proved who this was then; the session may have been revoked or the role changed since.
    const user = sessionUser(this.db, client.tokenHash);
    if (!user) return client.socket.close(CLOSE_SESSION_ENDED, 'session ended');
    client.user = user;

    let message: ClientMessage;
    try {
      message = clientMessageSchema.parse(JSON.parse(raw));
    } catch {
      return this.send(client, { kind: 'error', message: 'Malformed message' });
    }

    switch (message.kind) {
      case 'ping':
        return this.send(client, { kind: 'pong' });
      case 'presence':
        client.viewing = message.viewing;
        return this.publishPresence();
      case 'hello':
        this.sync(client, message.since);
        return this.publishPresence();
      case 'op': {
        const { result, event } = executeOp(this.db, user, message.op);
        // Broadcast before acknowledging: the sender applies the change before it drops its optimistic copy.
        if (event) this.publish(event);
        return this.send(client, { kind: 'result', result });
      }
    }
  }

  // Everything here is synchronous (better-sqlite3 on a single thread), so no write can
  // land between reading the log and subscribing. That is why there is no gap to reconcile.
  private sync(client: Client, since: number | null): void {
    const seq = latestSeq(this.db);
    if (since !== null && since <= seq && seq - since <= MAX_REPLAY) {
      this.send(client, { kind: 'replay', events: eventsSince(this.db, since, MAX_REPLAY), seq });
    } else {
      this.send(client, { kind: 'snapshot', seq, incidents: listIncidents(this.db), users: listUsers(this.db) });
    }
    client.synced = true;
  }

  private publishPresence(): void {
    const byUser = new Map<number, Presence>();
    for (const { user, viewing } of this.clients) {
      const entry = byUser.get(user.id) ?? { id: user.id, name: user.displayName, role: user.role, viewing: [] };
      if (viewing && !entry.viewing.includes(viewing)) entry.viewing.push(viewing);
      byUser.set(user.id, entry);
    }
    const users = [...byUser.values()].sort((a, b) => a.id - b.id);
    const frame = JSON.stringify({ kind: 'presence', users } satisfies ServerMessage);
    for (const client of this.clients) this.write(client, frame);
  }

  private send(client: Client, message: ServerMessage): void {
    this.write(client, JSON.stringify(message));
  }

  private write(client: Client, frame: string): void {
    if (client.socket.readyState !== WebSocket.OPEN) return;
    // A reader that cannot keep up is dropped rather than buffered without bound; it will reconnect and replay.
    if (client.socket.bufferedAmount > MAX_BUFFERED_BYTES) return client.socket.terminate();
    client.socket.send(frame);
  }

  private sweep(): void {
    for (const client of this.clients) {
      if (!client.alive) client.socket.terminate();
      else if (!sessionUser(this.db, client.tokenHash)) client.socket.close(CLOSE_SESSION_ENDED, 'session expired');
      else {
        client.alive = false;
        client.socket.ping();
      }
    }
  }
}
