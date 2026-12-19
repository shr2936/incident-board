import { randomBytes } from 'node:crypto';

export interface Config {
  port: number;
  dbPath: string;
  sessionSecret: string;
  production: boolean;
  seedDemo: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === 'production';
  let sessionSecret = env.SESSION_SECRET ?? '';
  const usable = sessionSecret.length >= 32 && !sessionSecret.startsWith('replace-with');

  if (!usable) {
    if (production) {
      throw new Error('SESSION_SECRET must be set to a random string of at least 32 characters in production');
    }
    // Per-process secret: sessions do not survive a restart, which is acceptable in development.
    sessionSecret = randomBytes(32).toString('hex');
  }

  return {
    port: Number(env.PORT) || 8140,
    dbPath: env.DB_PATH || 'data/board.db',
    sessionSecret,
    production,
    seedDemo: env.SEED_DEMO ? env.SEED_DEMO === 'true' : !production,
  };
}
