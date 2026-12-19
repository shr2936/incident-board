import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { visibleIncidents } from '../../src/client/sync/store';
import type { BoardEvent, Incident } from '../../src/shared/types';
import { MAX_REPLAY } from '../../src/server/realtime';
import {
  boardClient,
  createOp,
  noteOp,
  openSocket,
  startServer,
  updateOp,
  waitFor,
  type TestServer,
} from './harness';

let server: TestServer;
const cleanup: (() => void)[] = [];
beforeEach(async () => {
  server = await startServer();
});
afterEach(async () => {
  cleanup.splice(0).forEach((stop) => stop());
  await server.close();
});

const eventCount = () => server.db.prepare('SELECT COUNT(*) FROM events').pluck().get() as number;

async function connected(role: 'commander' | 'responder') {
  const session = await server.login(role);
  const harness = boardClient(server, session);
  cleanup.push(() => harness.client.stop());
  await harness.start();
  return { ...harness, session };
}

async function newIncident() {
  const commander = await server.login('commander');
  const op = createOp();
  await commander.request('/api/ops', op);
  return { id: op.opId, commander };
}

const titleOf = (incidents: Incident[], id: string) => incidents.find((i) => i.id === id);

describe('versioned conflicts', () => {
  it('lets exactly one of two updates from the same version win', async () => {
    const { id, commander } = await newIncident();
    const first = await commander.request('/api/ops', updateOp(id, 1, { status: 'investigating' }));
    const second = await commander.request('/api/ops', updateOp(id, 1, { status: 'mitigated' }));
    expect([first.status, second.status]).toEqual([200, 409]);
    expect(await second.json()).toMatchObject({
      status: 'conflict',
      current: { status: 'investigating', version: 2 },
    });
    expect(eventCount()).toBe(2);
  });

  it('notes do not bump the version, so they never cause a conflict', async () => {
    const { id, commander } = await newIncident();
    await commander.request('/api/ops', noteOp(id));
    expect((await commander.request('/api/ops', updateOp(id, 1, { severity: 'sev1' }))).status).toBe(200);
  });

  it('rolls back the losing client and tells it why', async () => {
    const { id } = await newIncident();
    const responder = await connected('responder');
    await responder.goOffline();
    responder.client.update(id, { status: 'mitigated' });
    expect(titleOf(visibleIncidents(responder.client.getState()), id)?.status).toBe('mitigated'); // optimistic

    const commander = await server.login('commander');
    await commander.request('/api/ops', updateOp(id, 1, { status: 'investigating' }));
    await responder.goOnline();

    await waitFor(() => responder.client.getState().notices[0]);
    const state = responder.client.getState();
    expect(state.pending).toHaveLength(0);
    expect(titleOf(visibleIncidents(state), id)).toMatchObject({ status: 'investigating', version: 2 });
    expect(state.notices[0]!.retry?.patch).toEqual({ status: 'mitigated' });
  });
});

describe('idempotency', () => {
  it('applies a resent operation once and returns the first result', async () => {
    const commander = await server.login('commander');
    const ws = await openSocket(server.wsUrl, commander.cookie);
    const op = createOp();
    ws.send({ kind: 'op', op });
    const first = await ws.next('result');
    ws.send({ kind: 'op', op });
    expect(await ws.next('result')).toEqual(first);
    expect((await commander.request('/api/ops', op)).status).toBe(200); // same across transports
    expect(eventCount()).toBe(1);
  });

  it('remembers a conflict rather than applying the retry later', async () => {
    const { id, commander } = await newIncident();
    const stale = updateOp(id, 2, { status: 'mitigated' });
    expect((await commander.request('/api/ops', stale)).status).toBe(409);
    await commander.request('/api/ops', updateOp(id, 1, { status: 'investigating' }));
    // The incident is now at version 2, which the stale op names; it must still report its original outcome.
    expect((await commander.request('/api/ops', stale)).status).toBe(409);
    expect(eventCount()).toBe(2);
  });

  it('refuses an opId reused for a different request', async () => {
    const commander = await server.login('commander');
    const op = createOp();
    await commander.request('/api/ops', op);
    expect((await commander.request('/api/ops', { ...op, title: 'Something else' })).status).toBe(422);
  });

  it('cannot rewrite history', () => {
    expect(() => server.db.prepare('DELETE FROM events').run()).not.toThrow(); // empty table: trigger is per row
    server.db.exec(
      `INSERT INTO incidents VALUES ('x','t','','sev1','open',NULL,1,'now','now');
       INSERT INTO events (incident_id, body) VALUES ('x','{}')`,
    );
    expect(() => server.db.prepare('DELETE FROM events').run()).toThrow(/append-only/);
    expect(() => server.db.prepare("UPDATE events SET body = '[]'").run()).toThrow(/append-only/);
  });
});

describe('live sync and reconnect', () => {
  it('fans an HTTP write out to socket clients', async () => {
    const responder = await connected('responder');
    const { id } = await newIncident();
    await waitFor(() => responder.client.getState().incidents[id]);
  });

  it('replays only the missed events, in order', async () => {
    const { id, commander } = await newIncident();
    const ws = await openSocket(server.wsUrl, commander.cookie);
    await commander.request('/api/ops', noteOp(id, 'one'));
    await commander.request('/api/ops', noteOp(id, 'two'));
    ws.send({ kind: 'hello', since: 1 });
    const replay = await ws.next('replay');
    expect(replay.events.map((e) => e.seq)).toEqual([2, 3]);
    expect(replay.seq).toBe(3);
  });

  it('falls back to a snapshot when too far behind or ahead of the log', async () => {
    const { id, commander } = await newIncident();
    const note = server.db.prepare('INSERT INTO events (incident_id, body) VALUES (?, ?)');
    for (let i = 0; i <= MAX_REPLAY; i++) note.run(id, '{}');
    const ws = await openSocket(server.wsUrl, commander.cookie);
    for (const since of [0, 10_000]) {
      ws.send({ kind: 'hello', since });
      expect((await ws.next('snapshot')).seq).toBe(MAX_REPLAY + 2);
    }
  });

  it('catches up after a dropped connection without a fresh snapshot', async () => {
    const responder = await connected('responder');
    await responder.goOffline();
    const { id, commander } = await newIncident();
    await commander.request('/api/ops', updateOp(id, 1, { status: 'investigating' }));
    await responder.goOnline();

    await waitFor(() => responder.client.getState().incidents[id]?.version === 2 || undefined);
    const hellos = responder.sent.filter((m) => m.kind === 'hello');
    expect(hellos.at(-1)).toEqual({ kind: 'hello', since: 0 });
  });

  it('delivers operations queued while offline, exactly once', async () => {
    const { id } = await newIncident();
    const responder = await connected('responder');
    await responder.goOffline();
    responder.client.submit(noteOp(id, 'written offline'));
    expect(eventCount()).toBe(1);
    await responder.goOnline();
    await waitFor(() => responder.client.getState().pending.length === 0 || undefined);
    expect(eventCount()).toBe(2);
  });

  it('does not duplicate a write whose acknowledgement was lost', async () => {
    const { id, commander } = await newIncident();
    const responder = await connected('responder');
    responder.network.dropIncoming = true; // the server receives the op; the client hears nothing back
    responder.client.submit(noteOp(id, 'did this arrive?'));
    await waitFor(() => (eventCount() === 2 ? true : undefined));
    expect(responder.client.getState().pending).toHaveLength(1);

    await responder.goOffline();
    responder.network.dropIncoming = false;
    await responder.goOnline();
    await waitFor(() => responder.client.getState().pending.length === 0 || undefined);

    const res = await commander.request(`/api/incidents/${id}/timeline`);
    const { events } = (await res.json()) as { events: BoardEvent[] };
    expect(events.map((e) => e.type)).toEqual(['incident.created', 'note.added']);
  });
});

describe('presence', () => {
  it('lists each user once with what they are viewing, and removes them on disconnect', async () => {
    const { id } = await newIncident();
    const commander = await connected('commander');
    const responder = await connected('responder');
    const secondTab = await openSocket(server.wsUrl, responder.session.cookie);
    responder.client.view(id);

    const names = () => commander.client.getState().presence.map((p) => p.id);
    await waitFor(() =>
      commander.client.getState().presence.some((p) => p.viewing.includes(id)) ? true : undefined,
    );
    expect(names()).toEqual([commander.session.user.id, responder.session.user.id]);

    secondTab.socket.close();
    responder.client.stop();
    await waitFor(() => (names().length === 1 ? true : undefined));
  });
});
