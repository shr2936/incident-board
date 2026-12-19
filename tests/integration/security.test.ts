import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLOSE_SESSION_ENDED } from '../../src/shared/types';
import { createOp, openSocket, startServer, updateOp, upgradeStatus, type TestServer } from './harness';

let server: TestServer;
beforeEach(async () => {
  server = await startServer();
});
afterEach(() => server.close());

const login = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${server.base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

describe('authentication', () => {
  it('sets an httpOnly, SameSite=Strict cookie and never stores the raw token or password', async () => {
    const res = await login({ username: 'demo-commander', password: 'demo-only-password' });
    const setCookie = res.headers.get('set-cookie')!;
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(await res.text()).not.toContain('password');

    const token = /sid=([^;]+)/.exec(setCookie)![1]!;
    const stored = JSON.stringify(server.db.prepare('SELECT * FROM sessions').all());
    expect(stored).not.toContain(token);
    const hashes = server.db.prepare('SELECT password_hash FROM users').pluck().all() as string[];
    expect(hashes.every((h) => h.startsWith('scrypt$'))).toBe(true);
    expect(new Set(hashes).size).toBe(3); // same password, different salts
  });

  it('answers a wrong password and an unknown user identically', async () => {
    const wrong = await login({ username: 'demo-viewer', password: 'nope' });
    const unknown = await login({ username: 'nobody', password: 'nope' });
    expect([wrong.status, unknown.status]).toEqual([401, 401]);
    expect(await wrong.json()).toEqual(await unknown.json());
  });

  it('rate limits repeated failures for one account', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await login({ username: 'demo-viewer', password: 'x' })).status);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('refuses unauthenticated and cross-origin requests on both transports', async () => {
    expect((await fetch(`${server.base}/api/incidents`)).status).toBe(401);
    expect(await upgradeStatus(server.wsUrl, {})).toBe(401);
    expect(await upgradeStatus(server.wsUrl, { cookie: 'sid=forged' })).toBe(401);

    const { cookie } = await server.login('commander');
    expect(await upgradeStatus(server.wsUrl, { cookie, origin: 'https://evil.example' })).toBe(403);
    const crossSite = await fetch(`${server.base}/api/ops`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify(createOp()),
    });
    expect(crossSite.status).toBe(403);
  });

  it('logout kills the session for HTTP and closes its open socket', async () => {
    const session = await server.login('commander');
    const ws = await openSocket(server.wsUrl, session.cookie);
    expect((await session.request('/api/logout', {})).status).toBe(204);
    expect(await ws.closed).toBe(CLOSE_SESSION_ENDED);
    expect((await session.request('/api/me')).status).toBe(401);
  });

  it('notices an expired session on the next socket message', async () => {
    const session = await server.login('commander');
    const ws = await openSocket(server.wsUrl, session.cookie);
    server.db.prepare('UPDATE sessions SET expires_at = 0').run();
    ws.send({ kind: 'op', op: createOp() });
    expect(await ws.closed).toBe(CLOSE_SESSION_ENDED);
    expect(server.db.prepare('SELECT COUNT(*) FROM incidents').pluck().get()).toBe(0);
  });
});

describe('role permissions are enforced by the server', () => {
  async function incident() {
    const commander = await server.login('commander');
    const op = createOp();
    await commander.request('/api/ops', op);
    return op.opId;
  }

  it('viewer cannot write over HTTP or WebSocket', async () => {
    const viewer = await server.login('viewer');
    expect((await viewer.request('/api/ops', createOp())).status).toBe(403);

    const ws = await openSocket(server.wsUrl, viewer.cookie);
    ws.send({ kind: 'op', op: createOp() });
    expect((await ws.next('result')).result).toMatchObject({ status: 'rejected', code: 'forbidden' });
    expect(server.db.prepare('SELECT COUNT(*) FROM events').pluck().get()).toBe(0);
  });

  it('responder cannot change severity or resolve over either transport', async () => {
    const id = await incident();
    const responder = await server.login('responder');
    const ws = await openSocket(server.wsUrl, responder.cookie);

    for (const patch of [{ severity: 'sev1' as const }, { status: 'resolved' as const }]) {
      expect((await responder.request('/api/ops', updateOp(id, 1, patch))).status).toBe(403);
      ws.send({ kind: 'op', op: updateOp(id, 1, patch) });
      expect((await ws.next('result')).result).toMatchObject({ status: 'rejected', code: 'forbidden' });
    }
    expect((await responder.request('/api/ops', updateOp(id, 1, { status: 'investigating' }))).status).toBe(200);
  });

  it('applies a role change to a socket that is already open', async () => {
    const commander = await server.login('commander');
    const ws = await openSocket(server.wsUrl, commander.cookie);
    server.db.prepare("UPDATE users SET role = 'viewer' WHERE id = ?").run(commander.user.id);
    ws.send({ kind: 'op', op: createOp() });
    expect((await ws.next('result')).result).toMatchObject({ status: 'rejected', code: 'forbidden' });
  });
});

describe('input validation', () => {
  it('rejects bad bodies with 400 and malformed frames with an error message', async () => {
    const commander = await server.login('commander');
    for (const body of [{}, { ...createOp(), title: 'x' }, { ...createOp(), extra: 1 }, { ...createOp(), opId: '1' }]) {
      expect((await commander.request('/api/ops', body)).status).toBe(400);
    }
    const ws = await openSocket(server.wsUrl, commander.cookie);
    ws.socket.send('not json');
    expect((await ws.next('error')).message).toBe('Malformed message');
    ws.send({ kind: 'ping' });
    await ws.next('pong'); // the connection survives
  });

  it('rejects an assignee that does not exist', async () => {
    const commander = await server.login('commander');
    const op = createOp();
    await commander.request('/api/ops', op);
    expect((await commander.request('/api/ops', updateOp(op.opId, 1, { assigneeId: 999 }))).status).toBe(400);
  });
});
