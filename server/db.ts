import pg from 'pg';
import { readFile } from 'node:fs/promises';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 15_000,
  statement_timeout: 15_000,
});
pool.on('error', (error) => console.error('Database connection error', error.message));

export type Database = pg.Pool | pg.PoolClient;

export async function transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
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

export async function migrate() {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(78520930)');
    await client.query(schema);
  });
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
export const knowledgeFields = 'id,project_id AS "projectId",concept,mastery,evidence_count AS "evidenceCount",misconception,due_at AS "dueAt"';
export const reviewFields = 'artifact_id AS "artifactId",card_index AS "cardIndex",due_at AS "dueAt",interval_days AS interval,last_rating AS "lastRating",repetitions';
