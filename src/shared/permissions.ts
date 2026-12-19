// One rule set, used twice: the server enforces it, the client only uses it to
// disable controls. The client's copy is a convenience, never a security boundary.
import type { Op } from './schema';
import type { Incident, User } from './types';

type Actor = Pick<User, 'id' | 'role'>;

/** Returns why `actor` may not perform `op`, or null when allowed. */
export function denialReason(actor: Actor, op: Op, current?: Incident): string | null {
  if (actor.role === 'viewer') return 'Viewers have read-only access';
  if (actor.role === 'commander' || op.type !== 'incident.update') return null;

  const { patch } = op;
  if (patch.title !== undefined) return 'Only a commander can rename an incident';
  if (patch.severity !== undefined) return 'Only a commander can change severity';
  if (patch.status !== undefined && (patch.status === 'resolved' || current?.status === 'resolved')) {
    return 'Only a commander can resolve or reopen an incident';
  }
  if (patch.assigneeId !== undefined) {
    const takingIt = patch.assigneeId === actor.id && (current?.assigneeId ?? null) === null;
    const droppingIt = patch.assigneeId === null && current?.assigneeId === actor.id;
    if (!takingIt && !droppingIt) return 'Responders can only take unassigned incidents or release their own';
  }
  return null;
}
