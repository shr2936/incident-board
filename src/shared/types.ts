import type { Patch, Role, Severity, Status } from './schema';

export interface User {
  id: number;
  username: string;
  displayName: string;
  role: Role;
}

export interface Incident {
  id: string;
  title: string;
  description: string;
  severity: Severity;
  status: Status;
  assigneeId: number | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

interface EventBase {
  seq: number;
  incidentId: string;
  opId: string;
  actor: { id: number; name: string };
  at: string;
}

export type BoardEvent = EventBase &
  (
    | { type: 'incident.created'; incident: Incident }
    | { type: 'incident.updated'; incident: Incident; changes: Patch }
    | { type: 'note.added'; text: string }
  );

export type OpResult =
  | { status: 'ok'; opId: string; incidentId: string; seq: number }
  | { status: 'conflict'; opId: string; incidentId: string; current: Incident }
  | { status: 'rejected'; opId: string; code: 'forbidden' | 'not_found' | 'invalid' | 'op_reused'; message: string };

export interface Presence {
  id: number;
  name: string;
  role: Role;
  viewing: string[];
}

export interface Snapshot {
  seq: number;
  incidents: Incident[];
  users: User[];
}

export type ServerMessage =
  | ({ kind: 'snapshot' } & Snapshot)
  | { kind: 'replay'; events: BoardEvent[]; seq: number }
  | { kind: 'event'; event: BoardEvent }
  | { kind: 'result'; result: OpResult }
  | { kind: 'presence'; users: Presence[] }
  | { kind: 'pong' }
  | { kind: 'error'; message: string };

/** WebSocket close code meaning "your session is gone; do not reconnect". */
export const CLOSE_SESSION_ENDED = 4001;
