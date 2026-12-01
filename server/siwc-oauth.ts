import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { reasoningEfforts, standardReasoningEfforts, type ReasoningEffort } from '../shared/protocol';
import { HttpError } from './http.js';

const issuer = 'https://auth.openai.com';
export const planApi = 'https://api.openai.com/v1';
const authorizeEndpoint = issuer + '/api/accounts/authorize';
const tokenEndpoint = issuer + '/api/accounts/oauth/token';
const jwks = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'), { timeoutDuration: 5000, cooldownDuration: 5000 });
const requestedScopes = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const dynamicRegistration = 'dynamic_agent_client';
const accessScopes = ['resource.invoke', 'chatgpt.tokens.use.direct'];
const reasoningEffortSchema = z.enum(reasoningEfforts);
const listedReasoningEffort = z.union([reasoningEffortSchema, z.object({ effort: reasoningEffortSchema }).transform(level => level.effort)]);

export const issuedClientId = z.string().regex(/^[a-zA-Z0-9_-]{1,240}$/).refine(value => value !== dynamicRegistration);
const token = z.string().min(1).max(64_000).regex(/^[\x21-\x7e]+$/);
const grantSchema = z.object({
  access_token: token,
  refresh_token: token.optional(),
  id_token: token.optional(),
  token_type: z.string().regex(/^Bearer$/i),
  expires_in: z.number().int().positive().max(24 * 3600),
  scope: z.string().max(2048).optional(),
});
export const planModelSchema = z.object({
  id: z.string().regex(/^[\w][\w.:/@+\-]{0,239}$/u),
  name: z.string().trim().min(1).max(180),
  reasoningEfforts: z.array(reasoningEffortSchema).max(reasoningEfforts.length).optional(),
  defaultReasoningEffort: reasoningEffortSchema.optional(),
});
export type PlanModel = z.infer<typeof planModelSchema>;

export function planReasoningEfforts(model: PlanModel): ReasoningEffort[] {
  if (model.reasoningEfforts) return model.reasoningEfforts;
  // Older cached catalogs contain only model IDs and names.
  return /^(?:gpt-[56](?:[.-]|$)|o[134](?:[.-]|$))/u.test(model.id) ? [...standardReasoningEfforts] : [];
}
export const planCredentialsSchema = z.object({
  accessToken: token,
  refreshToken: token.optional(),
  idToken: token.optional(),
  scopes: z.array(z.string().min(1).max(180)).max(60),
  expiresAt: z.number().int().positive(),
});
export type PlanCredentials = z.infer<typeof planCredentialsSchema>;
type Grant = z.infer<typeof grantSchema>;

export function hasPlanAccess(credentials?: PlanCredentials) {
  return !!credentials && accessScopes.every(scope => credentials.scopes.includes(scope));
}

export function newOAuthAttempt() {
  return {
    state: randomBytes(32).toString('base64url'),
    nonce: randomBytes(32).toString('base64url'),
    verifier: randomBytes(48).toString('base64url'),
  };
}

export function authorizationUrl(attempt: ReturnType<typeof newOAuthAttempt>, hostId: string, redirectUri: string, registration?: { clientId: string; email?: string; reconsent: boolean }) {
  const url = new URL(authorizeEndpoint);
  const params = url.searchParams;
  params.set('client_id', registration?.clientId ?? dynamicRegistration);
  if (!registration) params.set('agent_name_hint', 'Study AI');
  if (registration?.email) params.set('login_hint', registration.email);
  if (registration?.reconsent) params.set('prompt', 'consent');
  params.set('ext_agent_host_id', hostId);
  params.set('redirect_uri', redirectUri);
  params.set('response_type', 'code');
  params.set('scope', requestedScopes);
  params.set('resource', planApi);
  params.set('state', attempt.state);
  params.set('nonce', attempt.nonce);
  params.set('code_challenge_method', 'S256');
  params.set('code_challenge', createHash('sha256').update(attempt.verifier).digest('base64url'));
  return url.toString();
}

export async function verifiedIdentity(idToken: string, clientId: string, nonce: string, keySet: JWTVerifyGetKey = jwks) {
  const { payload } = await jwtVerify(idToken, keySet, {
    issuer, audience: clientId, requiredClaims: ['sub', 'exp', 'iat', 'nonce'], clockTolerance: 5,
  });
  if (!payload.sub || payload.sub.length > 1024 || payload.nonce !== nonce ||
    (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId) ||
    (payload.azp !== undefined && payload.azp !== clientId)) {
    throw new HttpError(422, 'ChatGPT could not verify this account for Study AI.');
  }
  return {
    subject: payload.sub,
    email: typeof payload.email === 'string' && payload.email.length <= 254 ? payload.email : undefined,
    name: typeof payload.name === 'string' && payload.name.length <= 140 ? payload.name : undefined,
  };
}

export function credentialsFromGrant(grant: Grant, previous?: PlanCredentials): PlanCredentials {
  return planCredentialsSchema.parse({
    accessToken: grant.access_token,
    refreshToken: grant.refresh_token ?? previous?.refreshToken,
    idToken: grant.id_token ?? previous?.idToken,
    scopes: grant.scope === undefined ? previous?.scopes ?? [] : [...new Set(grant.scope.split(/\s+/u).filter(Boolean))],
    expiresAt: Date.now() + grant.expires_in * 1000,
  });
}

export class GrantError extends Error {
  constructor(readonly code: string | undefined, readonly status: number) {
    super('ChatGPT could not authorize this connection.');
  }
}

async function requestGrant(fields: Record<string, string>, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(8000);
  const response = await fetch(tokenEndpoint, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...fields, resource: planApi }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const data: unknown = await response.json();
  if (!response.ok) {
    const error = z.object({ error: z.string() }).safeParse(data);
    throw new GrantError(error.success ? error.data.error : undefined, response.status);
  }
  return grantSchema.parse(data);
}

export async function exchangeCode(clientId: string, code: string, verifier: string, redirectUri: string, signal?: AbortSignal) {
  return requestGrant({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri }, signal);
}

export async function refreshGrant(clientId: string, refreshToken: string, signal?: AbortSignal) {
  return requestGrant({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken }, signal);
}

export function unusableRefresh(error: unknown): boolean {
  return error instanceof GrantError && [
    'invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
    'refresh_token_invalidated', 'refresh_token_reused',
  ].includes(error.code ?? '');
}

const errorCodes: Record<string, [string, number]> = {
  subscription_sharing_user_not_eligible: ['This ChatGPT account or workspace is not eligible for plan usage.', 403],
  subscription_sharing_usage_limit_exceeded: ['ChatGPT plan usage limit reached. Review limits in ChatGPT settings.', 429],
  subscription_sharing_usage_unavailable: ['ChatGPT plan usage is temporarily unavailable. Try again later.', 503],
  subscription_sharing_unsupported_capability: ['The selected ChatGPT model does not support this request.', 422],
  subscription_sharing_route_not_supported: ['ChatGPT plan usage is unavailable for this route.', 403],
  subscription_sharing_invalid_user: ['ChatGPT could not verify the connection. Reconnect it in Settings.', 401],
  chatpass_v2_scope_not_authorized: ['Allow Study AI to use your ChatGPT plan in Settings.', 403],
  chatpass_v2_invalid_authorization_context: ['ChatGPT plan authorization did not allow this request.', 403],
  subscription_sharing_user_unavailable: ['This ChatGPT workspace is temporarily unavailable.', 503],
};

export function planFailure(status: number, code?: string) {
  if (code && Object.hasOwn(errorCodes, code)) {
    const [message, suggestedStatus] = errorCodes[code];
    return new HttpError(status >= 400 && status < 600 ? status : suggestedStatus, message);
  }
  if (status === 401) return new HttpError(status, 'ChatGPT did not accept the active connection. Check your account in Settings.');
  if (status === 403) return new HttpError(status, 'ChatGPT plan permissions rejected this request.');
  if (status === 429) return new HttpError(status, 'ChatGPT plan usage limit reached. Review limits in ChatGPT settings.');
  if (status === 503) return new HttpError(status, 'ChatGPT plan usage is temporarily unavailable. Try again later.');
  return new HttpError(status >= 400 && status < 600 ? status : 502, 'ChatGPT plan usage could not complete this request.');
}

export async function planHttpFailure(response: Response) {
  const payload: unknown = await response.json().catch(() => undefined);
  const data = z.object({ error: z.object({ code: z.string().optional() }).optional() }).safeParse(payload);
  return planFailure(response.status, data.success ? data.data.error?.code : undefined);
}

export async function discoverPlanModels(accessToken: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(9000);
  const response = await fetch(planApi + '/models', {
    redirect: 'error', headers: { Authorization: 'Bearer ' + accessToken },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw await planHttpFailure(response);
  const payload = z.object({ models: z.array(z.unknown()) }).parse(await response.json());
  const unique = new Map<string, PlanModel>();
  for (const raw of payload.models) {
    const entry = z.object({
      slug: z.unknown(), display_name: z.unknown(), visibility: z.literal('list'),
      supported_reasoning_levels: z.unknown().optional(), default_reasoning_level: z.unknown().optional(),
    }).safeParse(raw);
    if (!entry.success) continue;
    const { slug, display_name, supported_reasoning_levels, default_reasoning_level } = entry.data;
    const levels = Array.isArray(supported_reasoning_levels) ? [...new Set(supported_reasoning_levels.flatMap(value => {
      const level = listedReasoningEffort.safeParse(value);
      return level.success ? [level.data] : [];
    }))] : undefined;
    const defaultLevel = reasoningEffortSchema.safeParse(default_reasoning_level);
    const model = planModelSchema.safeParse({
      id: slug, name: display_name,
      ...(levels && { reasoningEfforts: levels }),
      ...(defaultLevel.success && levels?.includes(defaultLevel.data) && { defaultReasoningEffort: defaultLevel.data }),
    });
    if (model.success && !unique.has(model.data.id)) unique.set(model.data.id, model.data);
  }
  return [...unique.values()].slice(0, 150);
}

type RevocableTokenType = 'refresh_token' | 'access_token';

async function revokeOnce(clientId: string, token: string, tokenType: RevocableTokenType) {
  const meta = await fetch(issuer + '/.well-known/openid-configuration', { redirect: 'error', signal: AbortSignal.timeout(4500) });
  if (!meta.ok) return false;
  const { revocation_endpoint } = z.object({ revocation_endpoint: z.url() }).parse(await meta.json());
  const endpoint = new URL(revocation_endpoint);
  if (endpoint.origin !== issuer || endpoint.username || endpoint.password || endpoint.hash) return false;
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4500),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, token_type_hint: tokenType, client_id: clientId }),
  });
  await response.body?.cancel().catch(() => undefined);
  return response.status === 200;
}

export async function revokeGrant(clientId: string, token: string, tokenType: RevocableTokenType = 'refresh_token') {
  if (await revokeOnce(clientId, token, tokenType).catch(() => false)) return true;
  await new Promise(resolve => setTimeout(resolve, 250));
  return revokeOnce(clientId, token, tokenType).catch(() => false);
}
