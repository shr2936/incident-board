import { describe, expect, it } from 'vitest';
import { applyEvent, applyResult, initialState, isSaving, visibleIncidents } from '../../src/client/sync/store';
import type { BoardEvent, Incident } from '../../src/shared/types';

const incident: Incident = {
  id: 'i1',
  title: 'API errors',
  description: '',
  severity: 'sev2',
  status: 'open',
  assigneeId: null,
  version: 1,
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
};
const base = { ...initialState, seq: 1, incidents: { i1: incident } };
const update = {
  type: 'incident.update' as const,
  opId: 'op1',
  incidentId: 'i1',
  baseVersion: 1,
  patch: { status: 'mitigated' as const },
};
const updated = (seq: number, opId: string, actorId: number, status: Incident['status']): BoardEvent => ({
  seq,
  opId,
  actor: { id: actorId, name: 'x' },
  at: '',
  incidentId: 'i1',
  type: 'incident.updated',
  changes: { status },
  incident: { ...incident, status, version: 2 },
});

describe('board store', () => {
  it('shows pending edits without touching confirmed state', () => {
    const state = { ...base, pending: [update] };
    expect(visibleIncidents(state)[0]!.status).toBe('mitigated');
    expect(state.incidents.i1!.status).toBe('open');
    expect(isSaving(state, 'i1')).toBe(true);
  });

  it('stops showing a pending edit once someone else has moved the version on', () => {
    const state = applyEvent({ ...base, pending: [update] }, updated(2, 'theirs', 2, 'investigating'), 1);
    expect(visibleIncidents(state)[0]!.status).toBe('investigating');
  });

  it('ignores events it has already applied', () => {
    const once = applyEvent(base, updated(2, 'a', 2, 'investigating'), 1);
    expect(applyEvent(once, updated(2, 'a', 2, 'investigating'), 1)).toBe(once);
  });

  it('clears a pending op when its own event arrives, but not for another user reusing the id', () => {
    const state = { ...base, pending: [update] };
    expect(applyEvent(state, updated(2, 'op1', 2, 'open'), 1).pending).toHaveLength(1);
    expect(applyEvent(state, updated(2, 'op1', 1, 'mitigated'), 1).pending).toHaveLength(0);
  });

  it('rolls back a rejected op with a notice', () => {
    const state = applyResult(
      { ...base, pending: [update] },
      { status: 'rejected', opId: 'op1', code: 'forbidden', message: 'No' },
    );
    expect(visibleIncidents(state)[0]!.status).toBe('open');
    expect(state.notices[0]!.message).toContain('No');
    expect(state.notices[0]!.retry).toBeUndefined();
  });

  it('adopts the server copy on conflict and keeps the edit for a deliberate retry', () => {
    const current = { ...incident, status: 'investigating' as const, version: 3 };
    const state = applyResult(
      { ...base, pending: [update] },
      { status: 'conflict', opId: 'op1', incidentId: 'i1', current },
    );
    expect(state.incidents.i1).toEqual(current);
    expect(state.notices[0]!.retry).toEqual(update);
  });

  it('renders a pending create as a card keyed by its opId', () => {
    const create = { type: 'incident.create' as const, opId: 'new', title: 'New', description: '', severity: 'sev3' as const };
    const cards = visibleIncidents({ ...base, pending: [create] });
    expect(cards.map((c) => c.id)).toEqual(['i1', 'new']);
  });
});
