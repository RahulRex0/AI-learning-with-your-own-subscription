import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Router, type Request } from 'express';
import { z } from 'zod';
import type { ReasoningEffort } from '../shared/protocol';
import { pool, transaction, type Database } from './db.js';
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

const columns = 'id,user_id,client_id,sealed_profile,models,active';
const callbackPath = '/auth/callback';
const flowLifetime = 300_000;
const contextApprovalMessage = 'Approve sharing study context with ChatGPT to continue.';
const activeAccountChanged = 'The active ChatGPT account changed. Reopen AI provider settings and try again.';
const pending = new Map<string, () => void>();
const notices = new Map<string, { message: string; expiresAt: number }>();
const issuedDuringRetry = new Map<string, { clientId: string; expiresAt: number }>();

export function localPlanOrigin() {
  if (process.env.SIWC_ENABLED !== 'true' || !/^[a-f0-9]{64}$/i.test(process.env.SIWC_TOKEN_KEY ?? '')) return null;
  if ((process.env.HOST || '127.0.0.1') !== '127.0.0.1' || (process.env.WEB_HOST || '127.0.0.1') !== '127.0.0.1') return null;
  if (Number(process.env.TRUST_PROXY_HOPS || 0) !== 0) return null;
  const port = Number(process.env.WEB_PORT || 5173);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  const origin = 'http://127.0.0.1' + (port === 80 ? '' : ':' + port);
  if (process.env.APP_ORIGIN && process.env.APP_ORIGIN.replace(/\/$/, '') !== origin) return null;
  return origin;
}

function key() {
  const value = process.env.SIWC_TOKEN_KEY;
  if (!value || !/^[a-f0-9]{64}$/i.test(value)) throw new HttpError(503, 'Set a Study AI ChatGPT credential key before connecting.');
  return Buffer.from(value, 'hex');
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

async function accountLock(db: Database, userId: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', ['study-ai-siwc:' + userId]);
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

async function saveAuthorization(userId: string, clientId: string, profile: Profile, models: unknown, stillActive: () => boolean) {
  await transaction(async db => {
    await accountLock(db, userId);
    if (!stillActive()) throw new HttpError(409, 'This ChatGPT sign-in was canceled.');
    const { rows: [existing] } = await db.query<Connection>(
      `SELECT ${columns} FROM siwc_connections WHERE user_id=$1 AND client_id=$2 FOR UPDATE`, [userId, clientId]);
    const previous = existing && openSiwcProfile(existing);
    if (previous && previous.subject !== profile.subject) {
      throw new HttpError(422, 'Choose the ChatGPT account originally associated with this connection.');
    }
    const { rows: [{ count }] } = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM siwc_connections WHERE user_id=$1', [userId]);
    if (!existing && count >= 12) throw new HttpError(409, 'This workspace already has 12 saved ChatGPT connections.');
    await db.query('UPDATE siwc_connections SET active=false WHERE user_id=$1 AND active', [userId]);
    await db.query(
      `INSERT INTO siwc_connections(user_id,client_id,sealed_profile,models,active) VALUES($1,$2,$3,$4::jsonb,true)
       ON CONFLICT (user_id,client_id) DO UPDATE SET sealed_profile=excluded.sealed_profile,models=excluded.models,active=true`,
      [userId, clientId, sealSiwcProfile({ ...profile, contextApprovedAt: previous?.contextApprovedAt }, userId, clientId), JSON.stringify(models)]);
  });
}

function stateMatches(value: string | null, expected: string) {
  return value !== null && /^[a-zA-Z0-9_-]{43}$/u.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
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

async function startOAuth(userId: string, localOrigin: string, selection: { connectionId?: string; newConnection?: boolean }) {
  pruneState();
  if (pending.has(userId)) throw new HttpError(409, 'Complete or cancel the ChatGPT sign-in already in progress.');
  if (pending.size >= 24) throw new HttpError(503, 'Try connecting your ChatGPT account again shortly.');
  let used = false;
  let redirectUri = '';
  let timer: NodeJS.Timeout | undefined;
  const exchange = new AbortController();
  const attempt = newOAuthAttempt();
  const cancel = () => {
    if (pending.get(userId) === cancel) pending.delete(userId);
    if (timer) clearTimeout(timer);
    exchange.abort();
    server.close();
  };
  const stillActive = () => pending.get(userId) === cancel;
  let exchangeClientId: string | undefined;
  const server = createServer((req, res) => { void finish(req, res); });
  pending.set(userId, cancel);
  notices.delete(userId);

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
      const credentials = credentialsFromGrant(grant);
      // A successful OAuth grant remains usable even if model discovery is temporarily unavailable.
      const models = hasPlanAccess(credentials) ? await discoverPlanModels(credentials.accessToken).catch(() => []) : [];
      await saveAuthorization(userId, client.data, { ...identity, credentials }, models, stillActive);
      issuedDuringRetry.delete(userId);
      htmlReply(res, 200, 'ChatGPT connected to Study AI.', localOrigin);
    } catch (error) {
      if (stillActive()) {
        if (error instanceof GrantError && error.code === 'invalid_grant' && exchangeClientId) {
          issuedDuringRetry.set(userId, { clientId: exchangeClientId, expiresAt: Date.now() + flowLifetime });
        }
        notices.set(userId, {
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
    const { rows: savedConnections } = await pool.query<Connection>(
      `SELECT ${columns} FROM siwc_connections WHERE user_id=$1 ORDER BY created_at`, [userId]);
    const savedProfiles = savedConnections.map(row => ({ row, profile: openSiwcProfile(row) }));
    if (savedProfiles.some(({ profile }) => profile.revocationPendingAt !== undefined)) {
      throw new HttpError(409, 'Retry the pending ChatGPT disconnect before connecting another account.');
    }
    const saved = selection.connectionId
      ? savedProfiles.find(({ row }) => row.id === selection.connectionId)
      : savedProfiles.find(({ row }) => row.active);
    const row = selection.newConnection ? undefined : saved?.row;
    if (selection.connectionId && !row) throw new HttpError(404, 'This ChatGPT connection was not found.');
    const profile = selection.newConnection ? undefined : saved?.profile;
    exchangeClientId = row?.client_id ?? (!selection.newConnection ? temporaryState(issuedDuringRetry, userId)?.clientId : undefined);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    const address = server.address();
    if (typeof address !== 'object' || address === null) throw new Error('Loopback callback could not bind.');
    redirectUri = 'http://127.0.0.1:' + address.port + callbackPath;
    server.unref();
    timer = setTimeout(() => {
      if (stillActive()) notices.set(userId, { message: 'ChatGPT sign-in expired. Try again.', expiresAt: Date.now() + flowLifetime });
      cancel();
    }, flowLifetime);
    timer.unref();
    return authorizationUrl(attempt, hostId, redirectUri, exchangeClientId ? {
      clientId: exchangeClientId, email: profile?.email, reconsent: !!profile?.credentials && !hasPlanAccess(profile.credentials),
    } : undefined);
  } catch (error) {
    cancel();
    throw error;
  }
}

function localMutation(req: Request) {
  const origin = localPlanOrigin();
  if (!origin) throw new HttpError(503, 'ChatGPT plan usage is unavailable on this Study AI instance.');
  if (req.get('origin') !== origin) throw new HttpError(403, 'Open Study AI from its 127.0.0.1 address to connect ChatGPT.');
  return origin;
}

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
  res.json({ authorizationUrl: await startOAuth(accountFrom(res).id, origin, input) });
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
