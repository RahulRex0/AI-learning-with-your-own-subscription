import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { ReasoningEffort } from '../shared/protocol';
import { cookieOptions, existingAccount, lockLoginSession, newLogin, rateLimit, setLoginCookie, tokenFrom } from './auth.js';
import { pool, storageTransaction, transaction, type Database } from './db.js';
import { accountFrom, HttpError, uuid } from './http.js';
import {
  authorizationUrl, credentialsFromGrant, discoverPlanModels, exchangeCode, GrantError, hasPlanAccess, issuedClientId,
  newOAuthAttempt, planCredentialsSchema, planModelSchema, planReasoningEfforts, refreshGrant, revokeGrant, unusableRefresh, verifiedIdentity,
} from './siwc-oauth.js';

const profileSchema = z.object({
  subject: z.string().min(1).max(1024), email: z.string().max(254).optional(), name: z.string().max(140).optional(),
  credentials: planCredentialsSchema.optional(),
  contextApprovedAt: z.number().int().positive().optional(),
  revocationPendingAt: z.number().int().positive().optional(),
});
type Profile = z.infer<typeof profileSchema>;
type Connection = {
  id: string; user_id: string; client_id: string; sealed_profile: string;
  models: unknown; active: boolean;
};
type Authorization = {
  clientId: string;
  profile: Profile;
  models: Awaited<ReturnType<typeof discoverPlanModels>>;
};
type Registration = NonNullable<Parameters<typeof authorizationUrl>[3]> & { accountSubject?: string };

const columns = 'id,user_id,client_id,sealed_profile,models,active';
const callbackPath = '/auth/callback';
const flowLifetime = 300_000;
const contextApprovalMessage = 'Approve sharing study context with ChatGPT to continue.';
const activeAccountChanged = 'The active ChatGPT account changed. Reopen AI provider settings and try again.';
const pending = new Map<string, () => void>();
const notices = new Map<string, { message: string; expiresAt: number }>();
const issuedDuringRetry = new Map<string, { clientId: string; expiresAt: number }>();
const keyFile = fileURLToPath(new URL('../.env.siwc-key', import.meta.url));
const keyPattern = /^[a-f0-9]{64}$/i;
let automaticKey: Buffer | null | undefined;

function readOrCreateKeyFile() {
  try {
    return readFileSync(keyFile, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const directory = mkdtempSync(keyFile + '-');
  const temporaryKey = join(directory, 'key');
  try {
    writeFileSync(temporaryKey, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    // Publish the complete file without replacing a key another process created.
    try {
      linkSync(temporaryKey, keyFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return readFileSync(keyFile, 'utf8').trim();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function credentialKey() {
  const configured = process.env.SIWC_TOKEN_KEY?.trim();
  if (configured) return keyPattern.test(configured) ? Buffer.from(configured, 'hex') : null;
  if (automaticKey === undefined) {
    try {
      const value = readOrCreateKeyFile();
      automaticKey = keyPattern.test(value) ? Buffer.from(value, 'hex') : null;
    } catch (error) {
      automaticKey = null;
      console.error('Could not load the local ChatGPT credential key', (error as NodeJS.ErrnoException).code ?? '');
    }
  }
  return automaticKey;
}

export function localPlanOrigin() {
  if (process.env.SIWC_ENABLED && process.env.SIWC_ENABLED !== 'true') return null;
  if ((process.env.HOST || '127.0.0.1') !== '127.0.0.1' || (process.env.WEB_HOST || '127.0.0.1') !== '127.0.0.1') return null;
  if (Number(process.env.TRUST_PROXY_HOPS || 0) !== 0) return null;
  const port = Number(process.env.WEB_PORT || 5173);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  const origin = 'http://127.0.0.1' + (port === 80 ? '' : ':' + port);
  if (process.env.APP_ORIGIN && process.env.APP_ORIGIN.replace(/\/$/, '') !== origin) return null;
  return credentialKey() ? origin : null;
}

function key() {
  const value = credentialKey();
  if (!value) throw new HttpError(503, 'Study AI could not load its ChatGPT credential key.');
  return value;
}

function associatedData(userId: string, clientId: string) {
  return Buffer.from(JSON.stringify(['study-ai-siwc-v1', userId, clientId]));
}

export function sealSiwcProfile(profile: Profile, userId: string, clientId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(associatedData(userId, clientId));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(profile)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

export function openSiwcProfile(connection: Pick<Connection, 'user_id' | 'client_id' | 'sealed_profile'>) {
  try {
    const encrypted = Buffer.from(connection.sealed_profile, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key(), encrypted.subarray(0, 12));
    decipher.setAAD(associatedData(connection.user_id, connection.client_id));
    decipher.setAuthTag(encrypted.subarray(12, 28));
    const plaintext = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString();
    return profileSchema.parse(JSON.parse(plaintext));
  } catch {
    throw new HttpError(409, 'Study AI could not unlock this ChatGPT connection. Check the local credential key.');
  }
}

function modelsFor(row: Connection) {
  const parsed = z.array(planModelSchema).max(150).safeParse(row.models);
  return parsed.success ? parsed.data : [];
}

function planStatus({ credentials, revocationPendingAt }: Profile) {
  const needsSignIn = revocationPendingAt !== undefined || !credentials || (!credentials.refreshToken && credentials.expiresAt <= Date.now());
  return { needsSignIn, planEnabled: !needsSignIn && hasPlanAccess(credentials) };
}

function summary(row: Connection) {
  const profile = openSiwcProfile(row);
  const { email, name, contextApprovedAt, revocationPendingAt } = profile;
  const { needsSignIn, planEnabled } = planStatus(profile);
  return {
    id: row.id, email, name, models: planEnabled ? modelsFor(row) : [], needsSignIn, planEnabled,
    contextApproved: planEnabled && contextApprovedAt !== undefined,
    revocationPending: revocationPendingAt !== undefined,
  };
}

async function activeConnection(db: Database, userId: string, lock = false) {
  const { rows: [row] } = await db.query<Connection>(
    `SELECT ${columns} FROM siwc_connections WHERE user_id=$1 AND active${lock ? ' FOR UPDATE' : ''}`, [userId]);
  return row;
}

export async function cachedSiwcConnection(userId: string) {
  if (!localPlanOrigin()) return undefined;
  const row = await activeConnection(pool, userId);
  return row ? summary(row) : undefined;
}

export async function requireSiwcContextApproval(userId: string, expectedConnectionId?: string) {
  const connection = await cachedSiwcConnection(userId);
  if (expectedConnectionId && connection?.id !== expectedConnectionId) throw new HttpError(409, activeAccountChanged);
  if (!connection) throw new HttpError(422, 'Connect your ChatGPT account in Settings first.');
  if (connection.needsSignIn) throw new HttpError(422, 'Reconnect your ChatGPT account in Settings.');
  if (!connection.planEnabled) throw new HttpError(422, 'Authorize Study AI to use your ChatGPT plan in Settings.');
  if (!connection.contextApproved) throw new HttpError(403, contextApprovalMessage);
  return connection.id;
}

async function installationHostId() {
  await pool.query('INSERT INTO siwc_installation DEFAULT VALUES ON CONFLICT (singleton) DO NOTHING');
  const { rows: [row] } = await pool.query<{ host_id: string }>('SELECT host_id FROM siwc_installation WHERE singleton');
  return 'urn:uuid:' + row.host_id;
}

async function encryptAndSave(db: Database, row: Connection, profile: Profile, models?: unknown) {
  const protectedProfile = sealSiwcProfile(profile, row.user_id, row.client_id);
  await db.query('UPDATE siwc_connections SET sealed_profile=$3,models=$4::jsonb WHERE id=$1 AND user_id=$2',
    [row.id, row.user_id, protectedProfile, JSON.stringify(models ?? modelsFor(row))]);
  return protectedProfile;
}

export async function siwcAccess(userId: string, model?: string, signal?: AbortSignal, expectedConnectionId?: string, reasoningEffort?: ReasoningEffort) {
  if (!localPlanOrigin()) throw new HttpError(503, 'ChatGPT plan usage is available only on an enabled local Study AI instance.');
  const result = await transaction(async db => {
    const row = await activeConnection(db, userId, true);
    if (expectedConnectionId && row?.id !== expectedConnectionId) throw new HttpError(409, activeAccountChanged);
    if (!row) return { error: 'Connect your ChatGPT account in Settings first.' } as const;
    const profile = openSiwcProfile(row);
    if (profile.revocationPendingAt !== undefined) {
      return { error: 'This ChatGPT disconnect is awaiting provider revocation. Retry it in Settings.' } as const;
    }
    const { credentials } = profile;
    if (!credentials) return { error: 'Reconnect your ChatGPT account in Settings.' } as const;
    if (!hasPlanAccess(credentials)) return { error: 'Authorize Study AI to use your ChatGPT plan in Settings.' } as const;
    if (model !== undefined && profile.contextApprovedAt === undefined) throw new HttpError(403, contextApprovalMessage);
    const models = modelsFor(row);
    const selectedModel = models.find(candidate => candidate.id === model);
    if (model && !selectedModel) {
      return { error: 'Choose a model from the active ChatGPT account in Settings.' } as const;
    }
    if (reasoningEffort && (!selectedModel || !planReasoningEfforts(selectedModel).includes(reasoningEffort))) {
      throw new HttpError(422, 'Choose a reasoning effort available for this ChatGPT model.');
    }
    if (credentials.expiresAt > Date.now() + 60_000 || (!credentials.refreshToken && credentials.expiresAt > Date.now())) {
      return { accessToken: credentials.accessToken, row } as const;
    }
    if (!credentials.refreshToken) return { error: 'This ChatGPT connection has expired. Reconnect it in Settings.' } as const;

    try {
      const refreshedGrant = await refreshGrant(row.client_id, credentials.refreshToken, signal);
      // OpenAI rotates refresh tokens. A malformed refresh must not overwrite a known grant.
      if (!refreshedGrant.refresh_token) throw new Error('Refresh response omitted its replacement token.');
      const refreshed = credentialsFromGrant(refreshedGrant, credentials);
      const sealed_profile = await encryptAndSave(db, row, { ...profile, credentials: refreshed }, hasPlanAccess(refreshed) ? models : []);
      if (!hasPlanAccess(refreshed)) return { error: 'Authorize Study AI to use your ChatGPT plan in Settings.' } as const;
      return { accessToken: refreshed.accessToken, row: { ...row, sealed_profile } } as const;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (unusableRefresh(error)) {
        await encryptAndSave(db, row, { ...profile, credentials: undefined }, []);
        return { error: 'This ChatGPT connection has expired. Reconnect it in Settings.' } as const;
      }
      throw new HttpError(503, 'ChatGPT could not refresh the connection. Try again later.');
    }
  });
  if (result.error !== undefined) throw new HttpError(422, result.error);
  return result;
}

export async function refreshSiwcModels(userId: string) {
  const { accessToken, row } = await siwcAccess(userId);
  let models;
  try { models = await discoverPlanModels(accessToken); }
  catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, 'ChatGPT could not load the active account’s models.');
  }
  const result = await pool.query('UPDATE siwc_connections SET models=$3::jsonb WHERE id=$1 AND user_id=$2 AND active AND sealed_profile=$4',
    [row.id, userId, JSON.stringify(models), row.sealed_profile]);
  if (!result.rowCount) throw new HttpError(409, 'The active ChatGPT connection changed. Refresh its models again.');
  return models;
}

async function accountLock(db: Database, userId: string, wait = true) {
  const key = 'study-ai-siwc:' + userId;
  if (wait) {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [key]);
    return;
  }
  // Account deletion can hold this lock while waiting for the storage lock.
  const { rows: [{ acquired }] } = await db.query<{ acquired: boolean }>(
    'SELECT pg_try_advisory_xact_lock(hashtext($1)::bigint) AS acquired', [key]);
  if (!acquired) throw new HttpError(409, 'Another change to this ChatGPT connection is in progress. Try again.');
}

async function revocationResult(row: Connection) {
  const profile = openSiwcProfile(row);
  const refreshToken = profile.credentials?.refreshToken;
  const revocableToken = refreshToken ?? profile.credentials?.accessToken;
  const confirmed = !revocableToken || await revokeGrant(row.client_id, revocableToken, refreshToken ? 'refresh_token' : 'access_token');
  return {
    confirmed,
    profile: {
      ...profile,
      credentials: confirmed ? undefined : profile.credentials,
      contextApprovedAt: undefined,
      revocationPendingAt: confirmed ? undefined : profile.revocationPendingAt ?? Date.now(),
    },
  };
}

async function revokeConnection(db: Database, row: Connection) {
  const outcome = await revocationResult(row);
  await encryptAndSave(db, row, outcome.profile, []);
  return outcome.confirmed;
}

export async function deleteAccountAfterSiwcRevocation(userId: string) {
  pending.get(userId)?.();
  return transaction(async db => {
    await accountLock(db, userId);
    const { rows } = await db.query<Connection>(
      `SELECT ${columns} FROM siwc_connections WHERE user_id=$1 ORDER BY created_at FOR UPDATE`, [userId]);
    const outcomes = await Promise.all(rows.map(async row => ({ row, ...await revocationResult(row) })));
    for (const { row, profile } of outcomes) await encryptAndSave(db, row, profile, []);
    if (outcomes.some(({ confirmed }) => !confirmed)) return false;
    await db.query('DELETE FROM users WHERE id=$1', [userId]);
    return true;
  });
}

async function saveAuthorization(
  db: Database, userId: string, authorization: Authorization,
  { stillActive, waitForLock = true, approveStudyContext = false }: {
    stillActive?: () => boolean; waitForLock?: boolean; approveStudyContext?: boolean;
  } = {},
) {
  const { clientId, profile } = authorization;
  await accountLock(db, userId, waitForLock);
  if (stillActive && !stillActive()) throw new HttpError(409, 'This ChatGPT sign-in was canceled.');
  const { rows: [existing] } = await db.query<Connection>(
    `SELECT ${columns} FROM siwc_connections WHERE user_id=$1 AND client_id=$2 FOR UPDATE`, [userId, clientId]);
  const previous = existing && openSiwcProfile(existing);
  if (previous && previous.subject !== profile.subject) {
    throw new HttpError(422, 'Choose the ChatGPT account originally associated with this connection.');
  }
  if (previous?.revocationPendingAt !== undefined) throw new HttpError(409, 'Retry the pending ChatGPT disconnect before reconnecting.');
  const { rows: [{ count }] } = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM siwc_connections WHERE user_id=$1', [userId]);
  if (!existing && count >= 12) throw new HttpError(409, 'This workspace already has 12 saved ChatGPT connections.');
  const planAuthorized = hasPlanAccess(profile.credentials);
  const models = planAuthorized && !authorization.models.length && existing
    ? modelsFor(existing) : authorization.models;
  const contextApprovedAt = previous?.contextApprovedAt
    ?? (approveStudyContext && planAuthorized ? Date.now() : undefined);
  await db.query('UPDATE siwc_connections SET active=false WHERE user_id=$1 AND active', [userId]);
  await db.query(
    `INSERT INTO siwc_connections(user_id,client_id,sealed_profile,models,active) VALUES($1,$2,$3,$4::jsonb,true)
     ON CONFLICT (user_id,client_id) DO UPDATE SET sealed_profile=excluded.sealed_profile,models=excluded.models,active=true`,
    [userId, clientId, sealSiwcProfile({ ...profile, contextApprovedAt }, userId, clientId), JSON.stringify(models)]);
  return models;
}

function stateMatches(value: string | null, expected: string) {
  return value !== null && /^[a-zA-Z0-9_-]{43}$/u.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}

function accountSubject(subject: string) {
  return createHash('sha256').update('https://auth.openai.com\0' + subject).digest('hex');
}

function singleParam(params: URLSearchParams, name: string) {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : null;
}

function htmlReply(res: ServerResponse, status: number, title: string, origin: string) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(`<!doctype html><html lang="en"><title>Study AI · ChatGPT</title><h1>${title}</h1><p><a href="${origin}">Return to Study AI</a></p></html>`);
}

function temporaryState<T extends { expiresAt: number }>(map: Map<string, T>, userId: string) {
  const value = map.get(userId);
  if (!value || value.expiresAt <= Date.now()) {
    map.delete(userId);
    return undefined;
  }
  return value;
}

function pruneState() {
  for (const [id, notice] of notices) if (notice.expiresAt <= Date.now()) notices.delete(id);
  for (const [id, retry] of issuedDuringRetry) if (retry.expiresAt <= Date.now()) issuedDuringRetry.delete(id);
}

async function startOAuth(
  flowId: string,
  localOrigin: string,
  registration: () => Promise<Registration | undefined>,
  complete: (authorization: Authorization, stillActive: () => boolean) => Promise<void>,
  successTitle = 'ChatGPT connected to Study AI.',
) {
  pruneState();
  if (pending.has(flowId)) throw new HttpError(409, 'Complete or cancel the ChatGPT sign-in already in progress.');
  if (pending.size >= 24) throw new HttpError(503, 'Try connecting your ChatGPT account again shortly.');
  let used = false;
  let redirectUri = '';
  let timer: NodeJS.Timeout | undefined;
  const exchange = new AbortController();
  const attempt = newOAuthAttempt();
  const cancel = () => {
    if (pending.get(flowId) === cancel) pending.delete(flowId);
    if (timer) clearTimeout(timer);
    exchange.abort();
    server.close();
  };
  const stillActive = () => pending.get(flowId) === cancel;
  let exchangeClientId: string | undefined;
  let saved: Registration | undefined;
  const server = createServer((req, res) => { void finish(req, res); });
  pending.set(flowId, cancel);
  notices.delete(flowId);

  async function finish(req: IncomingMessage, res: ServerResponse) {
    if (!redirectUri || !req.url?.startsWith('/')) {
      htmlReply(res, 404, 'ChatGPT callback not found.', localOrigin);
      return;
    }
    const endpoint = new URL(redirectUri);
    let returnUrl: URL;
    try { returnUrl = new URL(req.url, endpoint); }
    catch { htmlReply(res, 404, 'ChatGPT callback not found.', localOrigin); return; }
    if (req.method !== 'GET' || req.headers.host !== endpoint.host ||
      returnUrl.pathname !== callbackPath || returnUrl.origin !== endpoint.origin) {
      htmlReply(res, 404, 'ChatGPT callback not found.', localOrigin);
      return;
    }
    if (used || !stillActive() || !stateMatches(singleParam(returnUrl.searchParams, 'state'), attempt.state)) {
      htmlReply(res, 400, 'ChatGPT callback did not match this sign-in.', localOrigin);
      return;
    }
    used = true;
    if (timer) clearTimeout(timer);
    server.close();
    try {
      if (returnUrl.searchParams.has('error')) {
        throw new HttpError(403, 'ChatGPT sign-in was declined or canceled.');
      }
      const clientValues = returnUrl.searchParams.getAll('client_id');
      const client = issuedClientId.safeParse(clientValues[0] ?? exchangeClientId);
      const code = singleParam(returnUrl.searchParams, 'code');
      if (!client.success || clientValues.length > 1 || (exchangeClientId && client.data !== exchangeClientId)
        || !code || !/^[\x21-\x7e]{1,4096}$/u.test(code)) {
        throw new HttpError(422, 'ChatGPT did not complete this registration.');
      }
      exchangeClientId = client.data;
      const grant = await exchangeCode(client.data, code, attempt.verifier, redirectUri, exchange.signal);
      if (!grant.id_token) throw new HttpError(422, 'ChatGPT did not provide a verified account identity.');
      const identity = await verifiedIdentity(grant.id_token, client.data, attempt.nonce);
      if (saved?.accountSubject && saved.accountSubject !== accountSubject(identity.subject)) {
        throw new HttpError(422, 'Choose the ChatGPT account originally used to sign in to this workspace.');
      }
      const credentials = credentialsFromGrant(grant);
      // A successful OAuth grant remains usable even if model discovery is temporarily unavailable.
      const models = hasPlanAccess(credentials) ? await discoverPlanModels(credentials.accessToken).catch(() => []) : [];
      await complete({ clientId: client.data, profile: { ...identity, credentials }, models }, stillActive);
      issuedDuringRetry.delete(flowId);
      htmlReply(res, 200, successTitle, localOrigin);
    } catch (error) {
      if (stillActive()) {
        if (error instanceof GrantError && error.code === 'invalid_grant' && exchangeClientId) {
          issuedDuringRetry.set(flowId, { clientId: exchangeClientId, expiresAt: Date.now() + flowLifetime });
        }
        notices.set(flowId, {
          message: error instanceof HttpError ? error.message : 'ChatGPT sign-in could not complete. Please start again.',
          expiresAt: Date.now() + flowLifetime,
        });
      }
      htmlReply(res, 400, 'ChatGPT sign-in could not complete.', localOrigin);
    } finally {
      cancel();
    }
  }

  try {
    const hostId = await installationHostId();
    saved = await registration();
    exchangeClientId = saved?.clientId;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    const address = server.address();
    if (typeof address !== 'object' || address === null) throw new Error('Loopback callback could not bind.');
    redirectUri = 'http://127.0.0.1:' + address.port + callbackPath;
    server.unref();
    timer = setTimeout(() => {
      if (stillActive()) notices.set(flowId, { message: 'ChatGPT sign-in expired. Try again.', expiresAt: Date.now() + flowLifetime });
      cancel();
    }, flowLifetime);
    timer.unref();
    return authorizationUrl(attempt, hostId, redirectUri, saved);
  } catch (error) {
    cancel();
    throw error;
  }
}

async function connectionRegistration(userId: string, selection: { connectionId?: string; newConnection?: boolean }) {
  const { rows: savedConnections } = await pool.query<Connection>(
    `SELECT ${columns} FROM siwc_connections WHERE user_id=$1 ORDER BY created_at`, [userId]);
  const savedProfiles = savedConnections.map(row => ({ row, profile: openSiwcProfile(row) }));
  if (savedProfiles.some(({ profile }) => profile.revocationPendingAt !== undefined)) {
    throw new HttpError(409, 'Retry the pending ChatGPT disconnect before connecting another account.');
  }
  const retryClientId = temporaryState(issuedDuringRetry, userId)?.clientId;
  if (selection.newConnection) {
    // Reuse a registration issued during the failed add-account attempt, without
    // substituting a saved account whose reconnect attempt failed.
    return retryClientId && !savedConnections.some(row => row.client_id === retryClientId)
      ? { clientId: retryClientId, reconsent: false } : undefined;
  }
  const saved = selection.connectionId
    ? savedProfiles.find(({ row }) => row.id === selection.connectionId)
    : savedProfiles.find(({ row }) => row.active);
  if (selection.connectionId && !saved) throw new HttpError(404, 'This ChatGPT connection was not found.');
  const clientId = saved?.row.client_id ?? retryClientId;
  return clientId ? {
    clientId, email: saved?.profile.email,
    reconsent: !!saved?.profile.credentials && !hasPlanAccess(saved.profile.credentials),
  } : undefined;
}

function localMutation(req: Request) {
  const origin = localPlanOrigin();
  if (!origin) throw new HttpError(503, 'ChatGPT plan usage is unavailable on this Study AI instance.');
  if (req.get('origin') !== origin) throw new HttpError(403, 'Open Study AI from its 127.0.0.1 address to connect ChatGPT.');
  return origin;
}

const loginCookie = 'study_chatgpt_attempt';
const savedLoginCookie = 'study_chatgpt_registration';
const loginCookieOptions = { ...cookieOptions, sameSite: 'strict' as const, path: '/api/auth/chatgpt' };
type LinkTarget = { accountId: string; sessionToken: string };
type LoginAttempt = {
  authorization?: Authorization;
  finishing?: boolean;
  linkTarget?: LinkTarget;
  approveStudyContext: boolean;
  timer: NodeJS.Timeout;
  expiresAt: number;
};
const loginAttempts = new Map<string, LoginAttempt>();

function cookieValue(req: Request, name: string) {
  return req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}

function loginFlow(req: Request) {
  const token = cookieValue(req, loginCookie);
  return token && /^[a-f0-9]{64}$/.test(token) ? 'login:' + token : '';
}

function attemptFor(req: Request, flowId: string) {
  const attempt = loginAttempts.get(flowId);
  if (attempt?.linkTarget && attempt.linkTarget.sessionToken !== tokenFrom(req)) return undefined;
  return attempt;
}

function savedLoginSignature(accountId: string) {
  return createHmac('sha256', key()).update('study-ai-chatgpt-login:' + accountId).digest('base64url');
}

async function savedLoginRegistration(req: Request): Promise<Registration | undefined> {
  const value = cookieValue(req, savedLoginCookie);
  const parts = value?.split('.');
  if (!parts || parts.length !== 2 || !uuid.safeParse(parts[0]).success || !stateMatches(parts[1], savedLoginSignature(parts[0]))) return;
  const { rows: [account] } = await pool.query<{ chatgpt_login_client_id: string; chatgpt_subject: string }>(
    'SELECT chatgpt_login_client_id,chatgpt_subject FROM users WHERE id=$1 AND chatgpt_subject IS NOT NULL', [parts[0]]);
  if (account) return { clientId: account.chatgpt_login_client_id, reconsent: false, accountSubject: account.chatgpt_subject };
}

function clearLoginAttempt(flowId: string) {
  const attempt = loginAttempts.get(flowId);
  if (attempt) clearTimeout(attempt.timer);
  loginAttempts.delete(flowId);
  pending.get(flowId)?.();
  notices.delete(flowId);
  issuedDuringRetry.delete(flowId);
}

function rememberLogin(res: Response, accountId: string) {
  res.cookie(savedLoginCookie, accountId + '.' + savedLoginSignature(accountId), { ...loginCookieOptions, maxAge: 90 * 86_400_000 });
}

async function finishLogin(req: Request, res: Response, authorization: Authorization, approveStudyContext: boolean) {
  const subject = accountSubject(authorization.profile.subject);
  const name = authorization.profile.name?.trim().slice(0, 60) || 'ChatGPT learner';
  const { id, token } = await storageTransaction(async db => {
    const { rows: [account] } = await db.query<{ id: string; settings: { provider?: { id?: string; model?: string } } }>(
      `INSERT INTO users(name,chatgpt_subject,chatgpt_login_client_id) VALUES($1,$2,$3)
       ON CONFLICT (chatgpt_subject) DO UPDATE SET chatgpt_login_client_id=excluded.chatgpt_login_client_id
       RETURNING id,settings`, [name, subject, authorization.clientId]);
    const models = await saveAuthorization(db, account.id, authorization, { waitForLock: false, approveStudyContext });
    const saved = account.settings.provider;
    if (models.length && (!saved || (saved.id === 'chatgpt' && !models.some(model => model.id === saved.model)))) {
      await db.query("UPDATE users SET settings=jsonb_set(settings,'{provider}',$2::jsonb) WHERE id=$1",
        [account.id, JSON.stringify({ id: 'chatgpt', model: models[0].id })]);
    } else if (!models.length && saved?.id === 'chatgpt') {
      await db.query("UPDATE users SET settings=settings-'provider' WHERE id=$1", [account.id]);
    }
    return { id: account.id, token: await newLogin(db, account.id, tokenFrom(req)) };
  });
  setLoginCookie(res, token);
  rememberLogin(res, id);
}

async function closeEmptyWorkspace(db: Database, other: { id: string; email: string | null }, transfer: boolean) {
  const conflict = 'This ChatGPT account is already linked to a different Study AI workspace.';
  if (other.email !== null) throw new HttpError(409, conflict);
  const { rows: [{ present }] } = await db.query<{ present: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM study_sessions WHERE user_id=$1
      UNION ALL SELECT 1 FROM projects WHERE user_id=$1
      UNION ALL SELECT 1 FROM notes WHERE user_id=$1
      UNION ALL SELECT 1 FROM materials WHERE user_id=$1
      UNION ALL SELECT 1 FROM concepts WHERE user_id=$1
    ) AS present`, [other.id]);
  if (present) throw new HttpError(409, conflict);
  if (!transfer) {
    throw new HttpError(409, 'Confirm moving ChatGPT sign-in from the empty workspace.', 'chatgpt_empty_workspace');
  }
  await accountLock(db, other.id, false);
  await db.query('DELETE FROM users WHERE id=$1', [other.id]);
}

async function finishLink(res: Response, target: LinkTarget, authorization: Authorization, transfer: boolean) {
  const subject = accountSubject(authorization.profile.subject);
  const { accountId, sessionToken } = target;
  await storageTransaction(async db => {
    if (!await lockLoginSession(db, accountId, sessionToken)) {
      throw new HttpError(401, 'Sign in to your Study AI account again before linking ChatGPT.');
    }
    const { rows: [other] } = await db.query<{ id: string; email: string | null }>(
      'SELECT id,email FROM users WHERE chatgpt_subject=$1', [subject]);
    if (other && other.id !== accountId) {
      await closeEmptyWorkspace(db, other, transfer);
    }
    const linked = await db.query(
      `UPDATE users SET chatgpt_subject=$2, chatgpt_login_client_id=$3
       WHERE id=$1 AND email IS NOT NULL AND (chatgpt_subject IS NULL OR chatgpt_subject=$2)`,
      [accountId, subject, authorization.clientId]);
    if (!linked.rowCount) throw new HttpError(409, 'This Study AI account is already linked to a different ChatGPT account.');
    await saveAuthorization(db, accountId, authorization, { waitForLock: false });
  });
  rememberLogin(res, accountId);
}

export const siwcAuthRoutes = Router();
siwcAuthRoutes.get('/auth/chatgpt', (_req, res) => {
  res.json({ available: localPlanOrigin() !== null });
});

siwcAuthRoutes.post('/auth/chatgpt/start', rateLimit(15, 60_000), async (req, res) => {
  const origin = localMutation(req);
  const { link, approveStudyContext } = z.object({
    link: z.boolean().optional(),
    approveStudyContext: z.boolean().optional(),
  }).parse(req.body ?? {});
  const account = await existingAccount(req);
  let linkTarget: LinkTarget | undefined;
  if (link) {
    const sessionToken = tokenFrom(req);
    if (!account || !sessionToken) throw new HttpError(401, 'Sign in to Study AI before linking ChatGPT.');
    if (account.email === null || account.chatgpt_account) {
      throw new HttpError(409, 'Linking is available for an email account that has no ChatGPT sign-in yet.');
    }
    linkTarget = { accountId: account.id, sessionToken };
  } else if (account) {
    throw new HttpError(409, 'Sign out of Study AI before signing in with ChatGPT.');
  }
  const previous = loginFlow(req);
  const previousAttempt = attemptFor(req, previous);
  if (previousAttempt && (pending.has(previous) || previousAttempt.finishing)) {
    throw new HttpError(409, 'Complete or cancel the ChatGPT sign-in already in progress.');
  }
  const retryClientId = previousAttempt && !!previousAttempt.linkTarget === !!linkTarget
    ? temporaryState(issuedDuringRetry, previous)?.clientId : undefined;
  if (!loginAttempts.get(previous)?.finishing) clearLoginAttempt(previous);
  if (loginAttempts.size >= 24) throw new HttpError(503, 'Try signing in with ChatGPT again shortly.');
  const token = randomBytes(32).toString('hex');
  const flowId = 'login:' + token;
  const timer = setTimeout(() => {
    if (!loginAttempts.get(flowId)?.finishing) clearLoginAttempt(flowId);
  }, flowLifetime);
  timer.unref();
  const attempt: LoginAttempt = {
    timer, expiresAt: Date.now() + flowLifetime, linkTarget, approveStudyContext: !link && approveStudyContext === true,
  };
  loginAttempts.set(flowId, attempt);
  try {
    const registration = async () => (linkTarget ? undefined : await savedLoginRegistration(req))
      ?? (retryClientId ? { clientId: retryClientId, reconsent: false } : undefined);
    const url = await startOAuth(flowId, origin, registration, async (authorization, stillActive) => {
      if (!stillActive() || loginAttempts.get(flowId) !== attempt) throw new HttpError(409, 'This ChatGPT sign-in expired.');
      attempt.authorization = authorization;
    }, linkTarget ? 'ChatGPT authorization complete. Return to Study AI to finish linking.' : 'ChatGPT sign-in complete.');
    res.cookie(loginCookie, token, { ...loginCookieOptions, maxAge: flowLifetime });
    res.json({ authorizationUrl: url });
  } catch (error) {
    clearLoginAttempt(flowId);
    throw error;
  }
});

siwcAuthRoutes.get('/auth/chatgpt/status', async (req, res) => {
  const flowId = localPlanOrigin() ? loginFlow(req) : '';
  const attempt = attemptFor(req, flowId);
  if (!attempt || (attempt.linkTarget && !(await existingAccount(req)))) {
    res.json({ pending: false, ready: false });
    return;
  }
  res.json({
    pending: pending.has(flowId) || !!attempt.finishing, ready: !!attempt.authorization && !attempt.finishing,
    error: temporaryState(notices, flowId)?.message, ...(attempt.linkTarget ? { linking: true } : {}),
  });
});

siwcAuthRoutes.post('/auth/chatgpt/finish', async (req, res) => {
  localMutation(req);
  const { transfer = false } = z.object({ transfer: z.boolean().optional() }).parse(req.body ?? {});
  const flowId = loginFlow(req);
  const attempt = attemptFor(req, flowId);
  if (!attempt?.authorization || attempt.finishing) throw new HttpError(409, 'Start a new ChatGPT sign-in to continue.');
  attempt.finishing = true;
  try {
    if (attempt.linkTarget) {
      await finishLink(res, attempt.linkTarget, attempt.authorization, transfer);
    } else {
      if (await existingAccount(req)) throw new HttpError(409, 'This browser is already signed in to Study AI.');
      await finishLogin(req, res, attempt.authorization, attempt.approveStudyContext);
    }
    clearLoginAttempt(flowId);
    res.clearCookie(loginCookie, loginCookieOptions).status(204).end();
  } finally {
    attempt.finishing = false;
    if (Date.now() >= attempt.expiresAt) clearLoginAttempt(flowId);
  }
});

siwcAuthRoutes.post('/auth/chatgpt/cancel', (req, res) => {
  localMutation(req);
  const flowId = loginFlow(req);
  const attempt = attemptFor(req, flowId);
  if (attempt?.finishing) throw new HttpError(409, 'ChatGPT sign-in is already completing.');
  if (attempt) clearLoginAttempt(flowId);
  res.clearCookie(loginCookie, loginCookieOptions).status(204).end();
});

export const siwcRoutes = Router();
siwcRoutes.get('/siwc', async (_req, res) => {
  const user = accountFrom(res);
  if (!localPlanOrigin()) { res.json({ available: false, connections: [] }); return; }
  const { rows } = await pool.query<Connection>(
    `SELECT ${columns} FROM siwc_connections WHERE user_id=$1 ORDER BY active DESC,created_at`, [user.id]);
  const connections = rows.map(summary);
  res.json({
    available: true, pending: pending.has(user.id), error: temporaryState(notices, user.id)?.message,
    connection: connections[rows.findIndex(row => row.active)], connections,
  });
});

siwcRoutes.post('/siwc/start', async (req, res) => {
  const origin = localMutation(req);
  const input = z.object({ connectionId: uuid.optional(), newConnection: z.boolean().optional() }).parse(req.body ?? {});
  if (input.connectionId && input.newConnection) throw new HttpError(400, 'Choose a saved or a new ChatGPT connection.');
  const userId = accountFrom(res).id;
  const url = await startOAuth(userId, origin, () => connectionRegistration(userId, input), async (authorization, stillActive) => {
    await transaction(db => saveAuthorization(db, userId, authorization, { stillActive }));
  });
  res.json({ authorizationUrl: url });
});

siwcRoutes.post('/siwc/cancel', (req, res) => {
  localMutation(req);
  pending.get(accountFrom(res).id)?.();
  res.status(204).end();
});

siwcRoutes.post('/siwc/select', async (req, res) => {
  localMutation(req);
  const userId = accountFrom(res).id;
  const { connectionId } = z.object({ connectionId: uuid }).parse(req.body);
  pending.get(userId)?.();
  const selected = await transaction(async db => {
    await accountLock(db, userId);
    const { rows: [row] } = await db.query<Connection>(`SELECT ${columns} FROM siwc_connections WHERE id=$1 AND user_id=$2 FOR UPDATE`, [connectionId, userId]);
    if (!row) throw new HttpError(404, 'This ChatGPT connection was not found.');
    await db.query('UPDATE siwc_connections SET active=false WHERE user_id=$1 AND active', [userId]);
    await db.query('UPDATE siwc_connections SET active=true WHERE id=$1 AND user_id=$2', [connectionId, userId]);
    return summary(row);
  });
  notices.delete(userId);
  res.json({ connection: selected });
});

siwcRoutes.post('/siwc/models', async (req, res) => {
  localMutation(req);
  res.json({ models: await refreshSiwcModels(accountFrom(res).id) });
});

siwcRoutes.post('/siwc/approval', async (req, res) => {
  localMutation(req);
  const userId = accountFrom(res).id;
  const { connectionId, approved } = z.object({ connectionId: uuid, approved: z.boolean() }).parse(req.body);
  await transaction(async db => {
    await accountLock(db, userId);
    const row = await activeConnection(db, userId, true);
    if (!row || row.id !== connectionId) throw new HttpError(404, 'The active ChatGPT connection could not be found.');
    const profile = openSiwcProfile(row);
    if (approved && !planStatus(profile).planEnabled) {
      throw new HttpError(422, 'Connect an eligible ChatGPT plan before approving study context.');
    }
    if (approved === (profile.contextApprovedAt !== undefined)) return;
    await encryptAndSave(db, row, { ...profile, contextApprovedAt: approved ? Date.now() : undefined });
  });
  res.status(204).end();
});

siwcRoutes.delete('/siwc', async (req, res) => {
  localMutation(req);
  const userId = accountFrom(res).id;
  pending.get(userId)?.();
  const revoked = await transaction(async db => {
    await accountLock(db, userId);
    const row = await activeConnection(db, userId, true);
    if (!row) return true;
    return revokeConnection(db, row);
  });
  notices.delete(userId);
  res.json({ revoked });
});
