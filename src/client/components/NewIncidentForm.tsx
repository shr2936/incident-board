import { useState, type FormEvent } from 'react';
import { opSchema, SEVERITIES, type Severity } from '../../shared/schema';
import type { BoardClient } from '../sync/boardClient';

export function NewIncidentForm({ client }: { client: BoardClient }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [severity, setSeverity] = useState<Severity>('sev3');
  const [error, setError] = useState('');

  function submit(e: FormEvent) {
    e.preventDefault();
    // The same schema the server applies, so the user hears about a bad title without a round trip.
    const op = opSchema.safeParse({
      type: 'incident.create',
      opId: crypto.randomUUID(),
      title,
      description,
      severity,
    });
    if (!op.success) return setError(op.error.issues[0]!.message);
    client.submit(op.data);
    setTitle('');
    setDescription('');
    setError('');
  }

  return (
    <form className="new-incident" onSubmit={submit} aria-label="New incident">
      <input aria-label="Title" placeholder="New incident title" value={title} onChange={(e) => setTitle(e.target.value)} />
      <input
        aria-label="Description"
        placeholder="Description (optional)"
        value={description}
        maxLength={2000}
        onChange={(e) => setDescription(e.target.value)}
      />
      <select aria-label="New incident severity" value={severity} onChange={(e) => setSeverity(e.target.value as Severity)}>
        {SEVERITIES.map((s) => (
          <option key={s}>{s}</option>
        ))}
      </select>
      <button type="submit">Open incident</button>
      {error && <span role="alert">{error}</span>}
    </form>
  );
}
