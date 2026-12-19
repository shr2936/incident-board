// The wire contract. Server and client import the same definitions, so a shape
// change that only one side handles fails to type-check.
import { z } from 'zod';

export const ROLES = ['viewer', 'responder', 'commander'] as const;
export const STATUSES = ['open', 'investigating', 'mitigated', 'resolved'] as const;
export const SEVERITIES = ['sev1', 'sev2', 'sev3', 'sev4'] as const;

export type Role = (typeof ROLES)[number];
export type Status = (typeof STATUSES)[number];
export type Severity = (typeof SEVERITIES)[number];

const uuid = z.uuid();
const title = z.string().trim().min(3, 'Title needs at least 3 characters').max(120);
const description = z.string().trim().max(2000);

export const loginSchema = z.strictObject({ username: z.string().min(1).max(64), password: z.string().min(1).max(200) });

export const patchSchema = z
  .strictObject({
    title,
    description,
    severity: z.enum(SEVERITIES),
    status: z.enum(STATUSES),
    assigneeId: z.number().int().positive().nullable(),
  })
  .partial()
  .refine((p) => Object.keys(p).length > 0, 'Patch is empty');

export const opSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('incident.create'), opId: uuid, title, description, severity: z.enum(SEVERITIES) }),
  z.strictObject({
    type: z.literal('incident.update'),
    opId: uuid,
    incidentId: uuid,
    baseVersion: z.number().int().positive(),
    patch: patchSchema,
  }),
  z.strictObject({ type: z.literal('note.add'), opId: uuid, incidentId: uuid, text: z.string().trim().min(1).max(1000) }),
]);

export const clientMessageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('hello'), since: z.number().int().nonnegative().nullable() }),
  z.object({ kind: z.literal('op'), op: opSchema }),
  z.object({ kind: z.literal('presence'), viewing: uuid.nullable() }),
  z.object({ kind: z.literal('ping') }),
]);

export type Op = z.infer<typeof opSchema>;
export type Patch = z.infer<typeof patchSchema>;
export type ClientMessage = z.infer<typeof clientMessageSchema>;
