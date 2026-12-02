import type { Funding } from '../shared/protocol.js';
import { pool, transaction, type Database } from './db.js';
import { HttpError } from './http.js';

type InferenceSource = { funding: Funding; accountId?: string; key?: string };
type Usage = { inputTokens?: number; outputTokens?: number; totalTokens?: number };
type Release = (usage?: Usage) => Promise<void>;

const localCliAccount = '00000000-0000-0000-0000-000000000000';
// Must exceed the adapter's maximum upstream request duration. A crashed worker's
// request still counts toward usage, but its concurrency slot expires.
const leaseSeconds = 300;
const usageLock = 78520931;

export function usesSharedInference({ funding, accountId, key }: InferenceSource, env: Partial<NodeJS.ProcessEnv> = process.env) {
  // Loopback only describes network routing. A local daemon can proxy or run
  // inference on an operator's account, so public workspaces still need a grant.
  return funding === 'server-key' || funding === 'server-endpoint'
    || (funding === 'local' && (Boolean(key) || Boolean(accountId) && !trustedLocalInference(env)));
}

export function trustedLocalInference(env: Partial<NodeJS.ProcessEnv> = process.env) {
  if (env.STUDY_TRUSTED_LOCAL_INFERENCE !== 'true') return false;
  if ((env.HOST ?? '127.0.0.1') !== '127.0.0.1' || (env.WEB_HOST || '127.0.0.1') !== '127.0.0.1') return false;
  if (Number(env.TRUST_PROXY_HOPS || 0) !== 0) return false;
  const port = Number(env.WEB_PORT || 5173);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return false;
  const origin = 'http://127.0.0.1' + (port === 80 ? '' : ':' + port);
  return !env.APP_ORIGIN || env.APP_ORIGIN.replace(/\/$/u, '') === origin;
}

export async function canUseSharedInference(accountId?: string, db: Database = pool) {
  if (trustedLocalInference()) return true;
  if (!accountId) return false;
  const result = await db.query(`
    SELECT 1 FROM shared_inference_grants g JOIN users u ON u.id=g.user_id
    WHERE g.user_id=$1 AND (u.email IS NOT NULL OR u.chatgpt_subject IS NOT NULL)
  `, [accountId]);
  return Boolean(result.rowCount);
}

export async function assertInferenceAllowed(source: InferenceSource, db: Database = pool) {
  if (usesSharedInference(source) && !await canUseSharedInference(source.accountId, db)) {
    throw new HttpError(403, 'This account is not approved to use instance-funded inference. Connect your own provider in Settings or ask the instance operator for access.', 'inference_not_authorized');
  }
}

function limit(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value)) {
    throw new HttpError(503, 'The instance inference limits need administrator attention.', 'inference_not_authorized');
  }
  return value;
}

function sharedLimits() {
  return {
    accountRequests: limit('STUDY_INFERENCE_ACCOUNT_DAILY_REQUESTS', 40),
    accountTokens: limit('STUDY_INFERENCE_ACCOUNT_DAILY_TOKENS', 500_000),
    globalRequests: limit('STUDY_INFERENCE_GLOBAL_DAILY_REQUESTS', 400),
    globalTokens: limit('STUDY_INFERENCE_GLOBAL_DAILY_TOKENS', 4_000_000),
    accountActive: limit('STUDY_INFERENCE_ACCOUNT_CONCURRENCY', 2),
    globalActive: limit('STUDY_INFERENCE_GLOBAL_CONCURRENCY', 8),
  };
}

function countedTokens(usage: Usage | undefined) {
  const valid = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (valid(usage?.totalTokens) && usage.totalTokens > 0) return usage.totalTokens;
  if (valid(usage?.inputTokens) && valid(usage?.outputTokens)) {
    const total = usage.inputTokens + usage.outputTokens;
    if (valid(total) && total > 0) return total;
  }
  return undefined;
}

/** Reserve one upstream generation attempt, including its estimated input and maximum output. */
export async function reserveInference(source: InferenceSource, estimatedTokens: number, signal?: AbortSignal): Promise<Release> {
  signal?.throwIfAborted();
  if (!usesSharedInference(source)) return async () => {};
  const limits = sharedLimits();
  const account = source.accountId ?? localCliAccount;
  if (!Number.isSafeInteger(estimatedTokens) || estimatedTokens < 1) throw new RangeError('Invalid inference token estimate');

  const id = await transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock($1)', [usageLock]);
    signal?.throwIfAborted();
    await assertInferenceAllowed(source, db);
    const { rows: [{ day }] } = await db.query<{ day: string }>("SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date::text AS day");
    await db.query(`DELETE FROM shared_inference_usage WHERE usage_day < $1::date - 1
      AND expires_at <= clock_timestamp()`, [day]);
    const { rows: [totals] } = await db.query<{
      accountRequests: string; accountTokens: string; globalRequests: string; globalTokens: string; accountActive: string; globalActive: string;
    }>(`
      WITH time AS (SELECT clock_timestamp() AS now)
      SELECT
        count(*) FILTER (WHERE usage_day=$2::date AND account_id=$1) AS "accountRequests",
        COALESCE(sum(tokens) FILTER (WHERE usage_day=$2::date AND account_id=$1),0) AS "accountTokens",
        count(*) FILTER (WHERE usage_day=$2::date) AS "globalRequests",
        COALESCE(sum(tokens) FILTER (WHERE usage_day=$2::date),0) AS "globalTokens",
        count(*) FILTER (WHERE released_at IS NULL AND expires_at>time.now AND account_id=$1) AS "accountActive",
        count(*) FILTER (WHERE released_at IS NULL AND expires_at>time.now) AS "globalActive"
      FROM shared_inference_usage CROSS JOIN time
    `, [account, day]);
    if (BigInt(totals.accountRequests) >= BigInt(limits.accountRequests)
      || BigInt(totals.globalRequests) >= BigInt(limits.globalRequests)
      || BigInt(totals.accountTokens) + BigInt(estimatedTokens) > BigInt(limits.accountTokens)
      || BigInt(totals.globalTokens) + BigInt(estimatedTokens) > BigInt(limits.globalTokens)) {
      throw new HttpError(429, 'The daily limit for instance-funded inference has been reached. Try after midnight UTC or connect your own provider.', 'usage_limit_exceeded');
    }
    if (BigInt(totals.accountActive) >= BigInt(limits.accountActive) || BigInt(totals.globalActive) >= BigInt(limits.globalActive)) {
      throw new HttpError(429, 'Instance-funded inference is busy. Wait for another reply to finish and try again.', 'usage_limit_exceeded');
    }
    signal?.throwIfAborted();
    const { rows: [reservation] } = await db.query<{ id: string }>(`
      INSERT INTO shared_inference_usage(account_id,usage_day,tokens,expires_at)
      VALUES($1,$2::date,$3,clock_timestamp() + make_interval(secs => $4))
      RETURNING id
    `, [account, day, estimatedTokens, leaseSeconds]);
    return reservation.id;
  });

  return async (usage) => {
    try {
      await transaction(async (db) => {
        await db.query('SELECT pg_advisory_xact_lock($1)', [usageLock]);
        await db.query(`UPDATE shared_inference_usage SET tokens=COALESCE($2,tokens), released_at=clock_timestamp()
          WHERE id=$1 AND released_at IS NULL`, [id, countedTokens(usage) ?? null]);
      });
    } catch {
      // Preserve the reply if accounting is temporarily unavailable. The lease
      // still expires and the estimated usage remains recorded.
      console.warn(JSON.stringify({ event: 'shared_inference_settlement_failed' }));
    }
  };
}
