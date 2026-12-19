import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { User } from '../shared/types';
import type { Db } from './db';

export const SESSION_COOKIE = 'sid';
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const KEY_LENGTH = 64;

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await derive(password, Buffer.from(salt, 'base64'));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Verified against when the username does not exist, so response time does not reveal which names are real.
const decoyHash = hashPassword(randomBytes(16).toString('hex'));

const USER_COLUMNS = 'users.id, users.username, users.display_name AS displayName, users.role';

export async function authenticate(db: Db, username: string, password: string): Promise<User | null> {
  const row = db
    .prepare(`SELECT ${USER_COLUMNS}, password_hash AS passwordHash FROM users WHERE username = ?`)
    .get(username) as (User & { passwordHash: string }) | undefined;
  const ok = await verifyPassword(password, row?.passwordHash ?? (await decoyHash));
  if (!row || !ok) return null;
  const { passwordHash: _, ...user } = row;
  return user;
}

/** Only this keyed hash is stored, so a leaked database does not yield usable cookies. */
export function hashToken(token: string, secret: string): string {
  return createHmac('sha256', secret).update(token).digest('hex');
}

export function createSession(db: Db, userId: number, secret: string): string {
  const token = randomBytes(32).toString('base64url');
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
    hashToken(token, secret),
    userId,
    Date.now() + SESSION_TTL_MS,
  );
  return token;
}

/** Reads the user row each time, so a role change or logout applies to the very next request. */
export function sessionUser(db: Db, tokenHash: string): User | null {
  const row = db
    .prepare(
      `SELECT ${USER_COLUMNS} FROM sessions JOIN users ON users.id = sessions.user_id
       WHERE token_hash = ? AND expires_at > ?`,
    )
    .get(tokenHash, Date.now());
  return (row as User | undefined) ?? null;
}

export function deleteSession(db: Db, tokenHash: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

export function readCookie(header: string | undefined, name: string): string | null {
  for (const part of header?.split(';') ?? []) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return null;
}

export function listUsers(db: Db): User[] {
  return db.prepare(`SELECT ${USER_COLUMNS} FROM users ORDER BY id`).all() as User[];
}
