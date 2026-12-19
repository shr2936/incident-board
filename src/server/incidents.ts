// The only write path. HTTP and WebSocket both call executeOp, so validation,
// permissions, versioning and idempotency cannot drift apart between transports.
import { createHash } from 'node:crypto';
import { denialReason } from '../shared/permissions';
import type { Op } from '../shared/schema';
import type { BoardEvent, Incident, OpResult, User } from '../shared/types';
import type { Db } from './db';

const INCIDENT_COLUMNS = `id, title, description, severity, status, assignee_id AS assigneeId,
  version, created_at AS createdAt, updated_at AS updatedAt`;

export interface Outcome {
  result: OpResult;
  /** Present only when this call changed something and must be broadcast. */
  event?: BoardEvent;
}

type Rejection = Extract<OpResult, { status: 'rejected' }>;
type NewEvent = BoardEvent extends infer E ? (E extends BoardEvent ? Omit<E, 'seq'> : never) : never;

export function getIncident(db: Db, id: string): Incident | undefined {
  return db.prepare(`SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE id = ?`).get(id) as Incident | undefined;
}

export function listIncidents(db: Db): Incident[] {
  return db.prepare(`SELECT ${INCIDENT_COLUMNS} FROM incidents ORDER BY created_at, id`).all() as Incident[];
}

export function latestSeq(db: Db): number {
  return (db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get() as { seq: number }).seq;
}

function toEvents(rows: unknown[]): BoardEvent[] {
  return (rows as { seq: number; body: string }[]).map((r) => ({ ...JSON.parse(r.body), seq: r.seq }));
}

export function eventsSince(db: Db, seq: number, limit: number): BoardEvent[] {
  return toEvents(db.prepare('SELECT seq, body FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(seq, limit));
}

export function timeline(db: Db, incidentId: string): BoardEvent[] {
  return toEvents(db.prepare('SELECT seq, body FROM events WHERE incident_id = ? ORDER BY seq').all(incidentId));
}

function append(db: Db, event: NewEvent): BoardEvent {
  const { lastInsertRowid } = db
    .prepare('INSERT INTO events (incident_id, body) VALUES (?, ?)')
    .run(event.incidentId, JSON.stringify(event));
  return { ...event, seq: Number(lastInsertRowid) };
}

function reject(op: Op, code: Rejection['code'], message: string): Outcome {
  return { result: { status: 'rejected', opId: op.opId, code, message } };
}

function apply(db: Db, user: User, op: Op): Outcome {
  const now = new Date().toISOString();
  const incidentId = op.type === 'incident.create' ? op.opId : op.incidentId;
  const meta = { incidentId, opId: op.opId, actor: { id: user.id, name: user.displayName }, at: now };
  const current = op.type === 'incident.create' ? undefined : getIncident(db, op.incidentId);

  const denied = denialReason(user, op, current);
  if (denied) return reject(op, 'forbidden', denied);

  const ok = (event: BoardEvent): Outcome => ({
    result: { status: 'ok', opId: op.opId, incidentId, seq: event.seq },
    event,
  });

  if (op.type === 'incident.create') {
    // The incident takes the opId as its id, which lets the client render the card before the server answers.
    if (getIncident(db, op.opId)) return reject(op, 'invalid', 'That id is already in use');
    db.prepare(
      `INSERT INTO incidents (id, title, description, severity, status, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'open', 1, ?, ?)`,
    ).run(op.opId, op.title, op.description, op.severity, now, now);
    return ok(append(db, { ...meta, type: 'incident.created', incident: getIncident(db, op.opId)! }));
  }

  if (!current) return reject(op, 'not_found', 'No such incident');

  // Notes only append, so they cannot overwrite anyone's work: no version check and no version bump.
  if (op.type === 'note.add') return ok(append(db, { ...meta, type: 'note.added', text: op.text }));

  if (op.baseVersion !== current.version) {
    return { result: { status: 'conflict', opId: op.opId, incidentId, current } };
  }
  const next: Incident = { ...current, ...op.patch, version: current.version + 1, updatedAt: now };
  if (next.assigneeId !== null && !db.prepare('SELECT 1 FROM users WHERE id = ?').get(next.assigneeId)) {
    return reject(op, 'invalid', 'Unknown assignee');
  }
  db.prepare(
    `UPDATE incidents SET title = @title, description = @description, severity = @severity, status = @status,
       assignee_id = @assigneeId, version = @version, updated_at = @updatedAt WHERE id = @id`,
  ).run(next);
  return ok(append(db, { ...meta, type: 'incident.updated', incident: next, changes: op.patch }));
}

/** `op` must already have passed opSchema, which also fixes the key order the request hash relies on. */
export function executeOp(db: Db, user: User, op: Op): Outcome {
  const hash = createHash('sha256').update(JSON.stringify(op)).digest('hex');
  const run = db.transaction((): Outcome => {
    const seen = db
      .prepare('SELECT request_hash AS hash, result FROM ops WHERE user_id = ? AND op_id = ?')
      .get(user.id, op.opId) as { hash: string; result: string } | undefined;
    if (seen) {
      if (seen.hash !== hash) return reject(op, 'op_reused', 'opId was already used for a different request');
      return { result: JSON.parse(seen.result) };
    }

    const outcome = apply(db, user, op);
    // Rejections changed nothing and are not remembered: the same request may be valid later.
    if (outcome.result.status !== 'rejected') {
      db.prepare('INSERT INTO ops (user_id, op_id, request_hash, result) VALUES (?, ?, ?, ?)').run(
        user.id,
        op.opId,
        hash,
        JSON.stringify(outcome.result),
      );
    }
    return outcome;
  });
  // Takes the write lock up front, so a second process cannot change the row between the read and the write.
  return run.immediate();
}
