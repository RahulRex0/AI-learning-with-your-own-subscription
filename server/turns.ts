import { type Database, artifactFields, messageFields, pool, storageTransaction } from './db.js';
import { HttpError, ownedSession } from './http.js';
import { publicArtifact, type Artifact } from './learning.js';

export type TurnRequest = { id: string; hash: string };
export type TurnResult = {
  userMessageId: string;
  assistantMessageId: string;
  artifactIds: string[];
  answeredQuizId?: string;
  continuedQuizId?: string;
  notice?: string;
};

const active = new Map<string, AbortController>();
const trackedLeaseSeconds = 35;

async function lockSession(db: Database, sessionId: string, userId: string) {
  const { rowCount } = await db.query('SELECT 1 FROM study_sessions WHERE id=$1 AND user_id=$2 FOR UPDATE', [sessionId, userId]);
  if (!rowCount) throw new HttpError(404, 'Study session not found.');
}

export async function beginTurn(sessionId: string, userId: string, token: string, request?: TurnRequest) {
  return storageTransaction(async db => {
    await lockSession(db, sessionId, userId);
    if (request) {
      const { rows: [prior] } = await db.query<{ request_hash: string | null; cancelled: boolean; result: TurnResult | null }>(
        'SELECT request_hash,cancelled,result FROM conversation_turns WHERE session_id=$1 AND request_id=$2', [sessionId, request.id],
      );
      if (prior?.cancelled) throw new HttpError(409, 'This request was stopped. Send it again to start a new reply.');
      if (prior && prior.request_hash !== request.hash) throw new HttpError(409, 'That request ID was already used for a different message.');
      if (prior?.result) return prior.result;
    }
    const lock = await db.query(`
      INSERT INTO generation_locks(session_id,token,expires_at) VALUES($1,$2,now() + $3::integer * interval '1 second')
      ON CONFLICT(session_id) DO UPDATE SET token=excluded.token,expires_at=excluded.expires_at
      WHERE generation_locks.expires_at<=now() RETURNING token`, [sessionId, token, request ? trackedLeaseSeconds : 300]);
    if (!lock.rowCount) throw new HttpError(409, 'A response is already being generated for this session.');
    if (request) {
      await db.query(`INSERT INTO conversation_turns(session_id,request_id,request_hash,attempt_id)
        VALUES($1,$2,$3,$4) ON CONFLICT(session_id,request_id) DO UPDATE SET attempt_id=excluded.attempt_id`,
      [sessionId, request.id, request.hash, token]);
    }
  });
}

export async function completeTurn(db: Database, sessionId: string, token: string, request: TurnRequest | undefined, result: TurnResult) {
  const { rowCount } = await db.query('SELECT 1 FROM generation_locks WHERE session_id=$1 AND token=$2 AND expires_at>now()', [sessionId, token]);
  if (!rowCount) throw new HttpError(409, 'This reply expired. Send the message again.');
  if (request) {
    const saved = await db.query(`UPDATE conversation_turns SET result=$4
      WHERE session_id=$1 AND request_id=$2 AND attempt_id=$3 AND NOT cancelled AND result IS NULL RETURNING request_id`,
    [sessionId, request.id, token, JSON.stringify(result)]);
    if (!saved.rowCount) throw new HttpError(409, 'This tutor request was stopped.');
  }
}

export function releaseTurn(sessionId: string, token: string) {
  return pool.query('DELETE FROM generation_locks WHERE session_id=$1 AND token=$2', [sessionId, token]);
}

export function monitorTurn(sessionId: string, requestId: string, token: string, controller: AbortController) {
  active.set(token, controller);
  let checking = false;
  const poll = setInterval(async () => {
    if (checking || controller.signal.aborted) return;
    checking = true;
    try {
      const { rowCount } = await pool.query(`UPDATE generation_locks l
        SET expires_at=now() + $4::integer * interval '1 second'
        FROM conversation_turns t
        WHERE l.session_id=$1 AND l.token=$3 AND l.expires_at>now()
          AND t.session_id=l.session_id AND t.request_id=$2 AND t.attempt_id=l.token AND NOT t.cancelled`,
      [sessionId, requestId, token, trackedLeaseSeconds]);
      if (!rowCount) controller.abort();
    } catch {
      // The save transaction checks the authoritative cancellation state.
    } finally {
      checking = false;
    }
  }, 5000);
  poll.unref();
  return () => {
    clearInterval(poll);
    active.delete(token);
  };
}

export async function cancelTurn(sessionId: string, userId: string, requestId: string) {
  const token = await storageTransaction(async db => {
    await lockSession(db, sessionId, userId);
    const { rows: [turn] } = await db.query<{ attempt_id: string | null }>(`
      INSERT INTO conversation_turns(session_id,request_id,cancelled) VALUES($1,$2,true)
      ON CONFLICT(session_id,request_id) DO UPDATE SET cancelled=true
      WHERE conversation_turns.result IS NULL RETURNING attempt_id`, [sessionId, requestId]);
    if (turn?.attempt_id) {
      await db.query('DELETE FROM generation_locks WHERE session_id=$1 AND token=$2', [sessionId, turn.attempt_id]);
    }
    return turn?.attempt_id;
  });
  if (token) active.get(token)?.abort();
}

export async function readCompletedTurn(sessionId: string, userId: string, result: TurnResult) {
  const artifactIds = [...result.artifactIds, result.answeredQuizId, result.continuedQuizId].filter(id => id !== undefined);
  const [session, messages, artifacts] = await Promise.all([
    ownedSession(sessionId, userId),
    pool.query(`SELECT ${messageFields} FROM messages WHERE session_id=$1 AND user_id=$2 AND id=ANY($3::uuid[])`,
      [sessionId, userId, [result.userMessageId, result.assistantMessageId]]),
    pool.query<Artifact>(`SELECT ${artifactFields} FROM artifacts WHERE session_id=$1 AND user_id=$2 AND id=ANY($3::uuid[])`,
      [sessionId, userId, artifactIds]),
  ]);
  const userMessage = messages.rows.find(row => row.id === result.userMessageId);
  const assistantMessage = messages.rows.find(row => row.id === result.assistantMessageId);
  if (!userMessage || !assistantMessage) throw new HttpError(409, 'This saved reply is no longer available.');
  const byId = new Map(artifacts.rows.map(artifact => [artifact.id, publicArtifact(artifact)]));
  return {
    type: 'done' as const, session, userMessage, assistantMessage,
    artifacts: result.artifactIds.flatMap(id => byId.has(id) ? [byId.get(id)!] : []),
    answeredQuiz: result.answeredQuizId ? byId.get(result.answeredQuizId) : undefined,
    continuedQuiz: result.continuedQuizId ? byId.get(result.continuedQuizId) : undefined,
    notice: result.notice,
  };
}

export async function turnStatus(sessionId: string, userId: string, requestId: string) {
  await ownedSession(sessionId, userId);
  const { rows: [turn] } = await pool.query<{ result: TurnResult | null; cancelled: boolean; generating: boolean }>(`
    SELECT t.result,t.cancelled,EXISTS(SELECT 1 FROM generation_locks l
      WHERE l.session_id=t.session_id AND l.token=t.attempt_id AND l.expires_at>now()) AS generating
    FROM conversation_turns t WHERE t.session_id=$1 AND t.request_id=$2`, [sessionId, requestId]);
  if (!turn) return { status: 'unknown' as const };
  if (turn.result) return { status: 'completed' as const, result: await readCompletedTurn(sessionId, userId, turn.result) };
  if (turn.cancelled) return { status: 'interrupted' as const, stopped: true };
  return { status: turn.generating ? 'in-progress' as const : 'interrupted' as const };
}
