import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { BoardClient, type SocketLike } from '../../src/client/sync/boardClient';
import type { ClientMessage, Op, Severity } from '../../src/shared/schema';
import type { ServerMessage, User } from '../../src/shared/types';
import { openDb } from '../../src/server/db';
import { DEMO_PASSWORD, seedDemoUsers } from '../../src/server/seed';
import { createBoardServer } from '../../src/server/server';

export type RoleName = 'commander' | 'responder' | 'viewer';

export async function startServer() {
  const db = openDb(':memory:');
  await seedDemoUsers(db);
  const server = createBoardServer(db, {
    port: 0,
    dbPath: ':memory:',
    sessionSecret: 'test-secret-'.repeat(4),
    production: false,
    seedDemo: true,
  });
  await new Promise<void>((done) => server.http.listen(0, done));
  const { port } = server.http.address() as AddressInfo;
  const base = `http://localhost:${port}`;
  const wsUrl = `ws://localhost:${port}/ws`;

  return {
    db,
    hub: server.hub,
    base,
    wsUrl,
    async close() {
      await server.close();
      db.close();
    },
    async login(role: RoleName) {
      const res = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: `demo-${role}`, password: DEMO_PASSWORD }),
      });
      const { user } = (await res.json()) as { user: User };
      const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
      const request = (path: string, body?: unknown) =>
        fetch(base + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { cookie, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      return { user, cookie, request };
    },
  };
}

export type TestServer = Awaited<ReturnType<typeof startServer>>;

/** A bare socket that records everything, for asserting on the protocol itself. */
export async function openSocket(url: string, cookie: string) {
  const socket = new WebSocket(url, { headers: { cookie } });
  const messages: ServerMessage[] = [];
  socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
  const closed = new Promise<number>((done) => socket.on('close', done));
  await new Promise((done, fail) => socket.once('open', done).once('error', fail));
  let cursor = 0;
  return {
    socket,
    closed,
    messages,
    send: (message: ClientMessage) => socket.send(JSON.stringify(message)),
    /** Next unconsumed message of a kind; earlier messages of other kinds are skipped. */
    async next<K extends ServerMessage['kind']>(kind: K) {
      return waitFor(() => {
        while (cursor < messages.length) {
          const message = messages[cursor++]!;
          if (message.kind === kind) return message as Extract<ServerMessage, { kind: K }>;
        }
        return undefined;
      });
    },
  };
}

export function upgradeStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { headers });
    socket.on('unexpected-response', (_req, res) => resolve(res.statusCode!));
    socket.on('open', () => resolve(101));
    socket.on('error', () => {});
  });
}

/** A real BoardClient (the code the browser runs) over the ws package, with controllable faults. */
export function boardClient(server: TestServer, session: { user: User; cookie: string }) {
  const network = { up: true, dropIncoming: false };
  const sent: ClientMessage[] = [];
  const client = new BoardClient({
    userId: session.user.id,
    retryDelayMs: () => 20,
    connect: () => {
      const url = network.up ? server.wsUrl : 'ws://localhost:1/ws';
      const socket = new WebSocket(url, { headers: { cookie: session.cookie } });
      const like: SocketLike = {
        get readyState() {
          return socket.readyState;
        },
        send: (data) => {
          sent.push(JSON.parse(data));
          socket.send(data);
        },
        close: () => socket.close(),
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      socket.on('open', () => like.onopen?.({}));
      socket.on('message', (data) => {
        if (!network.dropIncoming) like.onmessage?.({ data: data.toString() });
      });
      socket.on('close', (code) => like.onclose?.({ code }));
      socket.on('error', (err) => like.onerror?.(err));
      return like;
    },
  });
  return {
    client,
    network,
    sent,
    async start() {
      client.start();
      await waitFor(() => client.getState().connection === 'live' || undefined);
    },
    /** Cuts the connection from the server side and keeps the client from getting back in. */
    async goOffline() {
      network.up = false;
      server.hub.disconnectAll();
      await waitFor(() => client.getState().connection !== 'live' || undefined);
    },
    async goOnline() {
      network.up = true;
      await waitFor(() => client.getState().connection === 'live' || undefined);
    },
  };
}

export async function waitFor<T>(probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((done) => setTimeout(done, 10));
  }
}

export const createOp = (title = 'Database failover', severity: Severity = 'sev2') => ({
  type: 'incident.create' as const,
  opId: randomUUID(),
  title,
  description: '',
  severity,
});

export const updateOp = (
  incidentId: string,
  baseVersion: number,
  patch: Extract<Op, { type: 'incident.update' }>['patch'],
) => ({ type: 'incident.update' as const, opId: randomUUID(), incidentId, baseVersion, patch });

export const noteOp = (incidentId: string, text = 'Looking into it') => ({
  type: 'note.add' as const,
  opId: randomUUID(),
  incidentId,
  text,
});
