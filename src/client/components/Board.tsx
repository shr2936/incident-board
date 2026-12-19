import { useEffect, useState, useSyncExternalStore, type DragEvent } from 'react';
import { denialReason } from '../../shared/permissions';
import { STATUSES, type Status } from '../../shared/schema';
import type { Incident, User } from '../../shared/types';
import { api, ApiError } from '../api';
import { BoardClient, type SocketLike } from '../sync/boardClient';
import { isSaving, visibleIncidents } from '../sync/store';
import { IncidentPanel } from './IncidentPanel';
import { NewIncidentForm } from './NewIncidentForm';
import { Notices } from './Notices';

const DRAG_TYPE = 'application/x-incident';
const CONNECTION_LABEL = { live: 'Live', offline: 'Offline, retrying', connecting: 'Connecting' };

export function Board({ user, onSignedOut }: { user: User; onSignedOut: () => void }) {
  const [client] = useState(
    () =>
      new BoardClient({
        userId: user.id,
        connect: () =>
          new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`) as SocketLike,
        onSessionEnded: onSignedOut,
        // A refused upgrade looks like any network failure to the browser, so ask over HTTP.
        onDisconnect: () =>
          void api.me().catch((err) => {
            if (err instanceof ApiError && err.status === 401) onSignedOut();
          }),
      }),
  );
  const state = useSyncExternalStore(client.subscribe, client.getState);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    client.start();
    return () => client.stop();
  }, [client]);

  useEffect(() => client.view(selectedId), [client, selectedId]);

  const incidents = visibleIncidents(state);
  const selected = incidents.find((i) => i.id === selectedId);
  const canCreate = user.role !== 'viewer';

  const canMove = (incident: Incident, status: Status) =>
    !isSaving(state, incident.id) &&
    !denialReason(
      user,
      { type: 'incident.update', opId: '', incidentId: incident.id, baseVersion: 1, patch: { status } },
      incident,
    );

  function drop(e: DragEvent, status: Status) {
    e.preventDefault();
    const incident = incidents.find((i) => i.id === e.dataTransfer.getData(DRAG_TYPE));
    if (incident && incident.status !== status && canMove(incident, status)) client.update(incident.id, { status });
  }

  return (
    <div className="app">
      <header>
        <h1>Incident board</h1>
        <span className={`connection ${state.connection}`} role="status">
          {CONNECTION_LABEL[state.connection]}
        </span>
        <ul className="presence" aria-label="People online">
          {state.presence.map((p) => (
            <li key={p.id}>{p.name}</li>
          ))}
        </ul>
        <span className="me">Signed in as {user.displayName}</span>
        <button type="button" onClick={() => void api.logout().finally(onSignedOut)}>
          Sign out
        </button>
      </header>

      <Notices state={state} client={client} />
      {canCreate && <NewIncidentForm client={client} />}

      <main>
        <div className="columns">
          {STATUSES.map((status) => {
            const cards = incidents.filter((i) => i.status === status);
            return (
              <section
                key={status}
                aria-label={status}
                className="column"
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => drop(e, status)}
              >
                <h2>
                  {status} <span>{cards.length}</span>
                </h2>
                <ul>
                  {cards.map((incident) => {
                    const saving = state.pending.some(
                      (op) => op.opId === incident.id || (op.type === 'incident.update' && op.incidentId === incident.id),
                    );
                    const viewers = state.presence.filter((p) => p.id !== user.id && p.viewing.includes(incident.id));
                    const assignee = state.users.find((u) => u.id === incident.assigneeId);
                    return (
                      <li key={incident.id}>
                        <button
                          type="button"
                          className={`card ${incident.severity}${saving ? ' saving' : ''}`}
                          aria-pressed={incident.id === selectedId}
                          draggable={canCreate && !saving}
                          onDragStart={(e) => e.dataTransfer.setData(DRAG_TYPE, incident.id)}
                          onClick={() => setSelectedId(incident.id)}
                        >
                          <span className="severity">{incident.severity}</span>
                          <strong>{incident.title}</strong>
                          <small>{assignee ? assignee.displayName : 'Unassigned'}</small>
                          {viewers.length > 0 && (
                            <small className="viewers">Viewing: {viewers.map((v) => v.name).join(', ')}</small>
                          )}
                          {saving && <small className="pending">Saving…</small>}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
        {selected && (
          <IncidentPanel
            key={selected.id}
            incident={selected}
            user={user}
            state={state}
            client={client}
            onClose={() => setSelectedId(null)}
          />
        )}
      </main>
    </div>
  );
}
