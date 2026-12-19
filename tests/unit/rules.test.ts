import { describe, expect, it } from 'vitest';
import { hashPassword, readCookie, verifyPassword } from '../../src/server/auth';
import { loadConfig } from '../../src/server/config';
import { createLoginLimiter } from '../../src/server/rateLimit';
import { denialReason } from '../../src/shared/permissions';
import { opSchema, type Patch } from '../../src/shared/schema';
import type { Incident } from '../../src/shared/types';

const incident = { status: 'open', assigneeId: null } as Incident;
const allowed = (role: 'viewer' | 'responder' | 'commander', patch: Patch, current: Partial<Incident> = {}) =>
  denialReason(
    { id: 7, role },
    { type: 'incident.update', opId: '', incidentId: '', baseVersion: 1, patch },
    { ...incident, ...current },
  ) === null;

describe('permissions', () => {
  it.each<[Patch, Partial<Incident>, boolean]>([
    [{ status: 'investigating' }, {}, true],
    [{ status: 'resolved' }, {}, false],
    [{ status: 'open' }, { status: 'resolved' }, false],
    [{ severity: 'sev1' }, {}, false],
    [{ title: 'New title' }, {}, false],
    [{ description: 'More detail' }, {}, true],
    [{ assigneeId: 7 }, {}, true],
    [{ assigneeId: 7 }, { assigneeId: 2 }, false],
    [{ assigneeId: 2 }, {}, false],
    [{ assigneeId: null }, { assigneeId: 7 }, true],
    [{ assigneeId: null }, { assigneeId: 2 }, false],
    [{ status: 'investigating', severity: 'sev1' }, {}, false],
  ])('responder %j on %j -> %s', (patch, current, expected) => {
    expect(allowed('responder', patch, current)).toBe(expected);
    expect(allowed('commander', patch, current)).toBe(true);
    expect(allowed('viewer', patch, current)).toBe(false);
  });
});

describe('shared schema', () => {
  const create = {
    type: 'incident.create',
    opId: '6f9619ff-8b86-4d01-b42d-00cf4fc964ff',
    title: '  Disk full  ',
    description: '',
    severity: 'sev3',
  };
  it('trims input', () => expect(opSchema.parse(create)).toMatchObject({ title: 'Disk full' }));
  it.each([
    { ...create, title: '   ' },
    { ...create, severity: 'sev9' },
    { ...create, role: 'commander' },
    { ...create, type: 'incident.delete' },
    { type: 'incident.update', opId: create.opId, incidentId: create.opId, baseVersion: 1, patch: {} },
    { type: 'incident.update', opId: create.opId, incidentId: create.opId, baseVersion: 1, patch: { version: 9 } },
  ])('rejects %j', (value) => expect(opSchema.safeParse(value).success).toBe(false));
});

describe('server helpers', () => {
  it('verifies only the right password', async () => {
    const hash = await hashPassword('correct horse');
    expect(await verifyPassword('correct horse', hash)).toBe(true);
    expect(await verifyPassword('wrong horse', hash)).toBe(false);
    expect(await verifyPassword('correct horse', 'garbage')).toBe(false);
  });

  it('reads one cookie out of a header', () => {
    expect(readCookie('a=1; sid=abc=def', 'sid')).toBe('abc=def');
    expect(readCookie(undefined, 'sid')).toBeNull();
  });

  it('refuses to start in production without a real session secret', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/SESSION_SECRET/);
    expect(() =>
      loadConfig({ NODE_ENV: 'production', SESSION_SECRET: 'replace-with-a-long-random-string' }),
    ).toThrow();
    const config = loadConfig({ NODE_ENV: 'production', SESSION_SECRET: 'a'.repeat(64) });
    expect(config.seedDemo).toBe(false);
  });

  it('generates a throwaway secret in development', () => {
    expect(loadConfig({}).sessionSecret).toHaveLength(64);
    expect(loadConfig({}).sessionSecret).not.toBe(loadConfig({}).sessionSecret);
  });

  it('limits attempts per key and window', () => {
    let now = 0;
    const limiter = createLoginLimiter(2, 1000, () => now);
    expect([1, 2, 3].map(() => limiter.tryAcquire('a'))).toEqual([true, true, false]);
    expect(limiter.tryAcquire('b')).toBe(true);
    now = 1000;
    expect(limiter.tryAcquire('a')).toBe(true);
  });
});
