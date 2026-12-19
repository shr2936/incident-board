// Pure state transitions. `incidents` holds only what the server has confirmed; optimistic
// edits live in `pending` and are layered on at read time, so rollback is just removal.
import type { Op } from '../../shared/schema';
import type { BoardEvent, Incident, OpResult, Presence, Snapshot, User } from '../../shared/types';

export type UpdateOp = Extract<Op, { type: 'incident.update' }>;

export interface Notice {
  id: string;
  message: string;
  /** Set for conflicts, so the user can deliberately re-apply over the newer version. */
  retry?: UpdateOp;
}

export interface BoardState {
  connection: 'connecting' | 'live' | 'offline';
  incidents: Record<string, Incident>;
  users: User[];
  presence: Presence[];
  seq: number | null;
  pending: Op[];
  notices: Notice[];
  /** Changes whenever an incident's history grows; the timeline view refetches on it. */
  revision: Record<string, number>;
}

export const initialState: BoardState = {
  connection: 'connecting',
  incidents: {},
  users: [],
  presence: [],
  seq: null,
  pending: [],
  notices: [],
  revision: {},
};

export function applySnapshot(state: BoardState, snapshot: Snapshot): BoardState {
  return {
    ...state,
    seq: snapshot.seq,
    users: snapshot.users,
    incidents: Object.fromEntries(snapshot.incidents.map((i) => [i.id, i])),
  };
}

export function applyEvent(state: BoardState, event: BoardEvent, myId: number): BoardState {
  if (state.seq !== null && event.seq <= state.seq) return state;
  return {
    ...state,
    seq: event.seq,
    incidents:
      event.type === 'note.added' ? state.incidents : { ...state.incidents, [event.incidentId]: event.incident },
    revision: { ...state.revision, [event.incidentId]: event.seq },
    // Seeing our own operation in the log confirms it, even if the acknowledgement was lost.
    pending: event.actor.id === myId ? state.pending.filter((op) => op.opId !== event.opId) : state.pending,
  };
}

export function applyResult(state: BoardState, result: OpResult): BoardState {
  const op = state.pending.find((p) => p.opId === result.opId);
  if (!op) return state;
  const next = { ...state, pending: state.pending.filter((p) => p !== op) };

  if (result.status === 'rejected') {
    next.notices = [...state.notices, { id: op.opId, message: `Change not saved: ${result.message}.` }];
  } else if (result.status === 'conflict') {
    const { current } = result;
    if (current.version >= (state.incidents[current.id]?.version ?? 0)) {
      next.incidents = { ...state.incidents, [current.id]: current };
    }
    next.notices = [
      ...state.notices,
      {
        id: op.opId,
        message: `"${current.title}" was changed by someone else first. Your edit was not applied.`,
        retry: op.type === 'incident.update' ? op : undefined,
      },
    ];
  }
  return next;
}

/** What the user sees: confirmed state with their unacknowledged operations applied on top. */
export function visibleIncidents(state: BoardState): Incident[] {
  const view = new Map(Object.entries(state.incidents));
  for (const op of state.pending) {
    if (op.type === 'incident.create' && !view.has(op.opId)) {
      view.set(op.opId, {
        id: op.opId,
        title: op.title,
        description: op.description,
        severity: op.severity,
        status: 'open',
        assigneeId: null,
        version: 1,
        createdAt: '9999', // sorts after every confirmed card
        updatedAt: '9999',
      });
    } else if (op.type === 'incident.update') {
      const base = view.get(op.incidentId);
      // A newer confirmed version means the server will refuse this op, so stop showing it.
      if (base && base.version === op.baseVersion) view.set(op.incidentId, { ...base, ...op.patch });
    }
  }
  return [...view.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/**
 * One unconfirmed update per incident. A second one would have to guess the version the
 * first will produce, and could then land on top of a change its author never saw.
 */
export function isSaving(state: BoardState, incidentId: string): boolean {
  return state.pending.some((op) => op.type === 'incident.update' && op.incidentId === incidentId);
}
