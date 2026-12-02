import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { pool, storageTransaction, type Database } from './db.js';
import { HttpError } from './http.js';

const scryptAsync = promisify(scrypt);
const cookieName = 'study_session';
const days = 30;
const maxLoginSessions = 10;
const credentials = z.object({
  email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
  password: z.string().min(10).max(200),
  name: z.string().trim().min(1).max(60).optional(),
});

export interface Account {
  id: string;
  email: string | null;
  name: string;
  settings: Record<string, unknown>;
  chatgpt_account?: boolean;
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function tokenFrom(req: Request) {
  const token = req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  return token && /^[a-f0-9]{64}$/.test(token) ? token : null;
}

export const cookieOptions = {
  httpOnly: true,
  secure: process.env.SECURE_COOKIES === 'true'
    || (process.env.SECURE_COOKIES !== 'false' && process.env.NODE_ENV === 'production'),
  sameSite: 'lax' as const,
  path: '/',
};

export async function newLogin(db: Database, accountId: string, oldToken: string | null = null) {
  const token = randomBytes(32).toString('hex');
  if (oldToken) await db.query('DELETE FROM login_sessions WHERE token_hash=$1', [digest(oldToken)]);
  await db.query(`DELETE FROM login_sessions WHERE token_hash IN (
    SELECT token_hash FROM login_sessions WHERE user_id=$1
    ORDER BY expires_at DESC, token_hash OFFSET $2
  ) OR (user_id=$1 AND expires_at<=now())`, [accountId, maxLoginSessions - 1]);
  await db.query("INSERT INTO login_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now() + interval '30 days')", [digest(token), accountId]);
  return token;
}

export function setLoginCookie(res: Response, token: string) {
  res.cookie(cookieName, token, { ...cookieOptions, maxAge: days * 86_400_000 });
}

export async function existingAccount(req: Request): Promise<Account | undefined> {
  const token = tokenFrom(req);
  if (!token) return undefined;
  const result = await pool.query<Account>(
    `SELECT u.id,u.email,u.name,u.settings,u.chatgpt_subject IS NOT NULL AS chatgpt_account
     FROM users u JOIN login_sessions s ON s.user_id=u.id WHERE s.token_hash=$1 AND s.expires_at>now()`,
    [digest(token)],
  );
  return result.rows[0];
}

export async function lockLoginSession(db: Database, accountId: string, token: string) {
  const result = await db.query(
    'SELECT 1 FROM login_sessions WHERE user_id=$1 AND token_hash=$2 AND expires_at>now() FOR UPDATE',
    [accountId, digest(token)]);
  return result.rowCount === 1;
}

export async function requireAccount(req: Request, res: Response, next: NextFunction) {
  const account = await existingAccount(req);
  if (!account) {
    res.status(401).json({ error: 'Open the workspace or sign in to continue.' });
    return;
  }
  res.locals.account = account;
  next();
}

export function isGuestAccount(account: Account) {
  return account.email === null && !account.chatgpt_account;
}

export function viewAccount(account: Account) {
  return {
    id: account.id, email: account.email, name: account.name, isGuest: isGuestAccount(account),
    ...(account.chatgpt_account ? { chatgptLinked: true as const } : {}),
  };
}

export function guestWorkspacesEnabled() {
  return process.env.STUDY_ALLOW_GUESTS === 'true';
}

export async function createGuest(req: Request, res: Response) {
  if (!req.get('origin')) throw new HttpError(403, 'Open the Study AI workspace to continue as a guest.');
  const existing = await existingAccount(req);
  if (existing) {
    res.json(viewAccount(existing));
    return;
  }
  if (!guestWorkspacesEnabled()) throw new HttpError(403, 'Sign in or create an account to open a workspace.');
  const result = await storageTransaction(async (db) => {
    const { rows: [account] } = await db.query<Account>('INSERT INTO users DEFAULT VALUES RETURNING id,email,name,settings');
    const token = await newLogin(db, account.id);
    return { account, token };
  });
  setLoginCookie(res, result.token);
  res.status(201).json(viewAccount(result.account));
}

async function hashPassword(password: string, salt = randomBytes(24).toString('hex')) {
  const key = (await scryptAsync(password, salt, 64)) as Buffer;
  return salt + ':' + key.toString('hex');
}

export async function register(req: Request, res: Response) {
  const { email, password, name } = credentials.parse(req.body);
  const passwordHash = await hashPassword(password);
  const guest = await existingAccount(req);
  const claimingGuest = guest !== undefined && isGuestAccount(guest);
  const { account, token } = await storageTransaction(async (db) => {
    const userName = name ?? email.split('@')[0].slice(0, 60);
    const values = [email, userName, passwordHash];
    const { rows: [claimed] } = claimingGuest
      ? await db.query<Account>('UPDATE users SET email=$1,name=$2,password_hash=$3 WHERE id=$4 AND email IS NULL AND chatgpt_subject IS NULL RETURNING id,email,name,settings', [...values, guest.id])
      : { rows: [] };
    if (claimingGuest && !claimed) {
      return { account: null, token: null };
    }
    const account = claimed ?? (await db.query<Account>(
      'INSERT INTO users(email,name,password_hash) VALUES($1,$2,$3) RETURNING id,email,name,settings',
      values,
    )).rows[0];
    return { account, token: await newLogin(db, account.id, tokenFrom(req)) };
  });
  if (!account || !token) {
    res.status(409).json({ error: 'This workspace is already linked to an account. Sign in to continue.' });
    return;
  }
  setLoginCookie(res, token);
  res.status(201).json(viewAccount(account));
}

export async function login(req: Request, res: Response) {
  const { email, password } = credentials.parse(req.body);
  const { rows: [account] } = await pool.query<Account & { password_hash: string }>(
    'SELECT id,email,name,settings,password_hash,chatgpt_subject IS NOT NULL AS chatgpt_account FROM users WHERE email=$1',
    [email],
  );
  const stored = account?.password_hash ?? '8a12b225d8816bdd4fec2faef968cb9acb98d2b83f4416cb5:' + '0'.repeat(128);
  const [salt, rawExpected] = stored.split(':');
  const actual = Buffer.from((await hashPassword(password, salt)).split(':')[1], 'hex');
  const expected = Buffer.from(rawExpected, 'hex');
  if (!timingSafeEqual(actual, expected) || !account) {
    res.status(401).json({ error: 'The email or password is incorrect.' });
    return;
  }
  const token = await storageTransaction((db) => newLogin(db, account.id, tokenFrom(req)));
  setLoginCookie(res, token);
  res.json(viewAccount(account));
}

export async function logout(req: Request, res: Response) {
  const token = tokenFrom(req);
  if (token) await pool.query('DELETE FROM login_sessions WHERE token_hash=$1', [digest(token)]);
  res.clearCookie(cookieName, cookieOptions).status(204).end();
}

interface RateEntry { count: number; reset: number }

export function rateLimit(limit: number, window: number, key: (req: Request, res: Response) => string = (req) => req.ip ?? 'unknown') {
  const entries = new Map<string, RateEntry>();
  const timer = setInterval(() => {
    for (const [key, entry] of entries) if (entry.reset <= Date.now()) entries.delete(key);
  }, window);
  timer.unref();

  return (req: Request, res: Response, next: NextFunction) => {
    const address = key(req, res);
    const time = Date.now();
    const entry = entries.get(address);
    if (!entry || entry.reset <= time) {
      if (entries.size >= 50_000 && !entry) {
        res.status(503).json({ error: 'The service is busy. Please try again shortly.' });
        return;
      }
      entries.set(address, { count: 1, reset: time + window });
    } else if (++entry.count > limit) {
      res.set('Retry-After', String(Math.ceil((entry.reset - time) / 1000)));
      res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
      return;
    }
    next();
  };
}
