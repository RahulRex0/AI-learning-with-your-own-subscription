import pg from 'pg';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 15_000,
  statement_timeout: 15_000,
});
pool.on('error', (error) => console.error('Database connection error', error.message));

export type Database = pg.Pool | pg.PoolClient;

export async function transaction<T>(
  work: (client: pg.PoolClient) => Promise<T>,
  { storage = false } = {},
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Match the statement triggers and take the lock before product row locks.
    if (storage) await client.query('SELECT pg_advisory_xact_lock(78520932)');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export function storageTransaction<T>(work: (client: pg.PoolClient) => Promise<T>) {
  return transaction(work, { storage: true });
}

export async function migrate() {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  const revision = createHash('sha256').update(schema).digest('hex');
  for (let attempt = 0; ; attempt++) {
    try {
      await transaction(async (client) => {
        await client.query("SET LOCAL lock_timeout = '3s'");
        await client.query("SET LOCAL statement_timeout = '5min'");
        await client.query('SELECT pg_advisory_xact_lock(78520930)');
        const { rows: [metadata] } = await client.query<{ present: boolean }>(`
          SELECT to_regclass(quote_ident(current_schema()) || '.study_ai_schema_revision') IS NOT NULL AS present`);
        if (metadata.present) {
          const current = await client.query('SELECT 1 FROM study_ai_schema_revision WHERE revision=$1', [revision]);
          if (current.rowCount) return;
        }
        await client.query('SELECT pg_advisory_xact_lock(78520932)');
        await client.query(schema);
        await client.query(`CREATE TABLE IF NOT EXISTS study_ai_schema_revision (
          singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), revision text NOT NULL)`);
        await client.query(`INSERT INTO study_ai_schema_revision(revision) VALUES($1)
          ON CONFLICT (singleton) DO UPDATE SET revision=excluded.revision`, [revision]);
      });
      return;
    } catch (error) {
      if (attempt >= 4 || !(error instanceof Error) || !('code' in error)
        || (error.code !== '55P03' && error.code !== '40P01')) throw error;
      await delay(250 * (attempt + 1));
    }
  }
}

export const projectFields = 'id,title,color,created_at AS "createdAt"';
export const sessionFields = 'id,title,mode,project_id AS "projectId",parent_session_id AS "parentSessionId",archived,temporary,branch_snapshot AS "branchSnapshot",updated_at AS "updatedAt"';
export const messageFields = 'id,role,content,activity,provider,model,prompt_version AS "promptVersion",interaction_intent AS "interactionIntent",created_at AS "createdAt"';
export const artifactFields = 'id,session_id AS "sessionId",message_id AS "messageId",component,state,state_version AS "stateVersion",updated_at AS "updatedAt"';
function resourceFields(table: 'materials' | 'notes', details: string) {
  return `id,session_id AS "sessionId",
    CASE WHEN session_id IS NULL THEN project_id ELSE (
      SELECT s.project_id FROM study_sessions s WHERE s.id=${table}.session_id AND s.user_id=${table}.user_id
    ) END AS "projectId",${details}`;
}
export const materialFields = resourceFields('materials', 'name,mime_type AS "mimeType",created_at AS "createdAt"');
export const noteFields = resourceFields('notes', 'title,content,updated_at AS "updatedAt"');
export const knowledgeFields = `id,project_id AS "projectId",concept,mastery,evidence_count AS "evidenceCount",
  misconception,due_at AS "dueAt",mastery_status AS "masteryStatus",verification_due_at AS "verificationDueAt"`;
export const evidenceFields = `source_type AS "sourceType",source_id AS "sourceId",score,misconception,
  created_at AS "createdAt",purpose,outcome,hint_count AS "hintCount",attempts,missed_criterion AS "missedCriterion"`;
export const reviewFields = 'artifact_id AS "artifactId",card_index AS "cardIndex",due_at AS "dueAt",interval_days AS interval,last_rating AS "lastRating",repetitions';
