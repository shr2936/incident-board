import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express, { type ErrorRequestHandler, type Request, type Response } from 'express';
import { loginSchema, opSchema } from '../shared/schema';
import type { OpResult, User } from '../shared/types';
import {
  authenticate,
  createSession,
  deleteSession,
  hashToken,
  listUsers,
  readCookie,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  sessionUser,
} from './auth';
import type { Config } from './config';
import type { Db } from './db';
import { executeOp, getIncident, latestSeq, listIncidents, timeline } from './incidents';
import { isSameOrigin } from './origin';
import { createLoginLimiter } from './rateLimit';
import type { Hub } from './realtime';

const STATUS_FOR: Record<Extract<OpResult, { status: 'rejected' }>['code'], number> = {
  forbidden: 403,
  not_found: 404,
  invalid: 400,
  op_reused: 422,
};

export function createApp(db: Db, hub: Hub, config: Config) {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    if (req.method !== 'GET' && !isSameOrigin(req)) return void res.status(403).json({ error: 'Cross-origin request' });
    next();
  });
  app.use(express.json({ limit: '16kb' }));

  const cookieOptions = { httpOnly: true, sameSite: 'strict', secure: config.production, path: '/' } as const;

  const tokenHashOf = (req: Request) => {
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    return token ? hashToken(token, config.sessionSecret) : null;
  };

  const signedIn = (handler: (req: Request, res: Response, user: User) => void) => (req: Request, res: Response) => {
    const tokenHash = tokenHashOf(req);
    const user = tokenHash ? sessionUser(db, tokenHash) : null;
    if (!user) return void res.status(401).json({ error: 'Not signed in' });
    handler(req, res, user);
  };

  const limiter = createLoginLimiter();

  app.post('/api/login', async (req, res, next) => {
    try {
      const body = loginSchema.safeParse(req.body);
      if (!body.success) return void res.status(400).json({ error: 'Username and password are required' });
      const key = `${req.ip}|${body.data.username}`;
      if (!limiter.tryAcquire(key)) return void res.status(429).json({ error: 'Too many attempts, wait a minute' });
      const user = await authenticate(db, body.data.username, body.data.password);
      if (!user) return void res.status(401).json({ error: 'Wrong username or password' });
      limiter.reset(key);
      const token = createSession(db, user.id, config.sessionSecret);
      res.cookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_TTL_MS }).json({ user });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/logout', (req, res) => {
    const tokenHash = tokenHashOf(req);
    if (tokenHash) {
      deleteSession(db, tokenHash);
      hub.endSession(tokenHash);
    }
    res.clearCookie(SESSION_COOKIE, cookieOptions).status(204).end();
  });

  app.get('/api/config', (_req, res) => void res.json({ demoAccounts: config.seedDemo }));

  app.get(
    '/api/me',
    signedIn((_req, res, user) => void res.json({ user })),
  );

  app.get(
    '/api/incidents',
    signedIn((_req, res) => void res.json({ seq: latestSeq(db), incidents: listIncidents(db), users: listUsers(db) })),
  );

  app.get(
    '/api/incidents/:id/timeline',
    signedIn((req, res) => {
      if (!getIncident(db, req.params.id!)) return void res.status(404).json({ error: 'No such incident' });
      res.json({ events: timeline(db, req.params.id!) });
    }),
  );

  app.post(
    '/api/ops',
    signedIn((req, res, user) => {
      const op = opSchema.safeParse(req.body);
      if (!op.success) return void res.status(400).json({ error: 'Invalid operation', issues: op.error.issues });
      const { result, event } = executeOp(db, user, op.data);
      if (event) hub.publish(event);
      const status = result.status === 'ok' ? 200 : result.status === 'conflict' ? 409 : STATUS_FOR[result.code];
      res.status(status).json(result);
    }),
  );

  app.use('/api', (_req, res) => void res.status(404).json({ error: 'Not found' }));

  const clientDir = fileURLToPath(new URL('../../dist/client', import.meta.url));
  if (existsSync(clientDir)) app.use(express.static(clientDir));

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    const status = typeof err?.status === 'number' ? err.status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: status === 500 ? 'Server error' : 'Bad request' });
  };
  app.use(onError);

  return app;
}
