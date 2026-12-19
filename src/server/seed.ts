// DEMO ONLY. Public, well-known credentials and made-up incidents so the board is usable from a fresh clone.
import { randomUUID } from 'node:crypto';
import type { Patch, Severity } from '../shared/schema';
import type { User } from '../shared/types';
import { hashPassword, listUsers } from './auth';
import type { Db } from './db';
import { executeOp } from './incidents';

export const DEMO_PASSWORD = 'demo-only-password';

const DEMO_USERS = [
  ['demo-commander', 'Casey (commander)', 'commander'],
  ['demo-responder', 'Robin (responder)', 'responder'],
  ['demo-viewer', 'Val (viewer)', 'viewer'],
] as const;

export async function seedDemoUsers(db: Db): Promise<boolean> {
  if (listUsers(db).length > 0) return false;
  const insert = db.prepare('INSERT INTO users (username, display_name, role, password_hash) VALUES (?, ?, ?, ?)');
  for (const [username, displayName, role] of DEMO_USERS) {
    insert.run(username, displayName, role, await hashPassword(DEMO_PASSWORD));
  }
  return true;
}

/** Goes through executeOp so the sample data has a real event history. */
export function seedDemoIncidents(db: Db): void {
  const [commander, responder] = listUsers(db) as [User, User];
  const create = (title: string, description: string, severity: Severity) => {
    const opId = randomUUID();
    executeOp(db, commander, { type: 'incident.create', opId, title, description, severity });
    return opId;
  };
  const update = (incidentId: string, patch: Patch) =>
    executeOp(db, commander, { type: 'incident.update', opId: randomUUID(), incidentId, baseVersion: 1, patch });
  const note = (incidentId: string, text: string) =>
    executeOp(db, responder, { type: 'note.add', opId: randomUUID(), incidentId, text });

  const checkout = create('Checkout API returning 503s', 'Synthetic sample: elevated errors on payment submit.', 'sev1');
  update(checkout, { status: 'investigating', assigneeId: responder.id });
  note(checkout, 'Error rate began right after the last config rollout.');
  note(checkout, 'Rolling back the config in one region first.');

  const lag = create('Search indexing lag above 15 minutes', 'Synthetic sample: queue depth keeps growing.', 'sev2');
  update(lag, { status: 'mitigated', assigneeId: commander.id });
  create('Stale avatars served from CDN', 'Synthetic sample: cache headers look wrong.', 'sev3');
  const cert = create('TLS certificate expiry warning', 'Synthetic sample: staging certificate renewal.', 'sev4');
  update(cert, { status: 'resolved' });
}
