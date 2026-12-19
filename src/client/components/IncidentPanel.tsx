import { useEffect, useState, type FormEvent } from 'react';
import { denialReason } from '../../shared/permissions';
import { opSchema, SEVERITIES, STATUSES, type Patch, type Severity, type Status } from '../../shared/schema';
import type { BoardEvent, Incident, User } from '../../shared/types';
import { api } from '../api';
import type { BoardClient } from '../sync/boardClient';
import { isSaving, type BoardState } from '../sync/store';

interface Props {
  incident: Incident;
  user: User;
  state: BoardState;
  client: BoardClient;
  onClose: () => void;
}

export function IncidentPanel({ incident, user, state, client, onClose }: Props) {
  const [events, setEvents] = useState<BoardEvent[]>([]);
  const [note, setNote] = useState('');
  const revision = state.revision[incident.id];

  useEffect(() => {
    let stale = false;
    api.timeline(incident.id).then(
      (r) => !stale && setEvents(r.events),
      () => {}, // Not created yet, or offline; the next revision or reconnect retries.
    );
    return () => {
      stale = true;
    };
  }, [incident.id, revision, state.connection]);

  const saving = isSaving(state, incident.id);
  const creating = !state.incidents[incident.id];
  const userName = (id: number | null) => state.users.find((u) => u.id === id)?.displayName ?? 'nobody';
  const allowed = (patch: Patch) =>
    !denialReason(user, { type: 'incident.update', opId: '', incidentId: incident.id, baseVersion: 1, patch }, incident);
  const locked = saving || creating || user.role === 'viewer';

  function addNote(e: FormEvent) {
    e.preventDefault();
    const op = opSchema.safeParse({ type: 'note.add', opId: crypto.randomUUID(), incidentId: incident.id, text: note });
    if (!op.success) return;
    client.submit(op.data);
    setNote('');
  }

  const describe = (event: BoardEvent): string => {
    if (event.type === 'incident.created') return `opened this as ${event.incident.severity}`;
    if (event.type === 'note.added') return 'added a note';
    return Object.entries(event.changes)
      .map(([field, value]) => {
        if (field === 'assigneeId') return `assigned ${userName(value as number | null)}`;
        if (field === 'title' || field === 'description') return `edited the ${field}`;
        return `set ${field} to ${value}`;
      })
      .join(', ');
  };

  const pendingNotes = state.pending.flatMap((op) =>
    op.type === 'note.add' && op.incidentId === incident.id ? [op] : [],
  );

  return (
    <aside className="panel" aria-label="Incident details">
      <div className="panel-head">
        <h2>{incident.title}</h2>
        <button type="button" onClick={onClose} aria-label="Close details">
          ×
        </button>
      </div>
      <p>{incident.description || 'No description.'}</p>

      <label>
        Status
        <select
          value={incident.status}
          disabled={locked}
          onChange={(e) => client.update(incident.id, { status: e.target.value as Status })}
        >
          {STATUSES.map((s) => (
            <option key={s} value={s} disabled={s !== incident.status && !allowed({ status: s })}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <label>
        Severity
        <select
          value={incident.severity}
          disabled={locked || !allowed({ severity: incident.severity })}
          onChange={(e) => client.update(incident.id, { severity: e.target.value as Severity })}
        >
          {SEVERITIES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <label>
        Assignee
        <select
          value={incident.assigneeId ?? ''}
          disabled={locked}
          onChange={(e) => client.update(incident.id, { assigneeId: e.target.value ? Number(e.target.value) : null })}
        >
          <option value="" disabled={incident.assigneeId !== null && !allowed({ assigneeId: null })}>
            Unassigned
          </option>
          {state.users
            .filter((u) => u.role !== 'viewer')
            .map((u) => (
              <option key={u.id} value={u.id} disabled={u.id !== incident.assigneeId && !allowed({ assigneeId: u.id })}>
                {u.displayName}
              </option>
            ))}
        </select>
      </label>

      {user.role !== 'viewer' && (
        <form onSubmit={addNote}>
          <label>
            Note
            <textarea value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} disabled={creating} />
          </label>
          <button type="submit" disabled={creating || !note.trim()}>
            Add note
          </button>
        </form>
      )}

      <h3>Timeline</h3>
      <ol className="timeline">
        {events.map((event) => (
          <li key={event.seq}>
            <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString()}</time>
            <span>
              <strong>{event.actor.name}</strong> {describe(event)}
            </span>
            {event.type === 'note.added' && <blockquote>{event.text}</blockquote>}
          </li>
        ))}
        {pendingNotes.map((op) => (
          <li key={op.opId} className="pending">
            <span>Sending note…</span>
            <blockquote>{op.text}</blockquote>
          </li>
        ))}
      </ol>
    </aside>
  );
}
