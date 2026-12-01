import { Router } from 'express';
import { z } from 'zod';
import { credentialSourceSchema, modeSchema, providerIdSchema, reasoningEfforts } from '../shared/protocol.js';
import { cookieOptions, existingAccount, guestWorkspacesEnabled, type Account, viewAccount } from './auth.js';
import { artifactFields, knowledgeFields, materialFields, messageFields, noteFields, pool, projectFields, reviewFields, sessionFields, storageTransaction } from './db.js';
import { accountFrom, HttpError, optionalId, ownedProject, ownedSession, title, uuid } from './http.js';
import { publicArtifact, type Artifact } from './learning.js';
import { getAccountProviderCatalog } from './providers.js';
import { deleteAccountAfterSiwcRevocation } from './siwc.js';
import { isSearchAvailable } from './tutor.js';

export const savedProviderSchema = z.object({
  id: providerIdSchema,
  model: z.string().trim().min(1).max(240).regex(/^[^\u0000-\u001f\u007f]+$/),
  reasoningEffort: z.enum(reasoningEfforts).optional(),
  credentialSource: credentialSourceSchema.optional(),
});
const settings = z.object({
  appearance: z.enum(['light', 'dark', 'system']).optional(),
  defaultMode: modeSchema.optional(),
  provider: savedProviderSchema.nullable().optional(),
  teachingStyle: z.string().trim().max(80).optional(),
  memoryEnabled: z.boolean().optional(),
  pace: z.string().trim().max(80).optional(),
  difficulty: z.string().trim().max(80).optional(),
  explanationDepth: z.enum(['adaptive', 'brief', 'detailed']).optional(),
  deckDueOnly: z.boolean().optional(),
});

function viewSettings(account: Account) {
  return {
    appearance: 'light',
    defaultMode: 'adaptive',
    teachingStyle: 'adaptive',
    memoryEnabled: true,
    ...account.settings,
  };
}

async function snapshot(user: Account, search?: string, includeArchived = false) {
  const filter = search?.trim();
  const sessionArguments: unknown[] = [user.id, includeArchived];
  if (filter) sessionArguments.push(filter);
  const [projects, sessions, artifacts, materials, notes, knowledge, reviews] = await Promise.all([
    pool.query(`SELECT ${projectFields} FROM projects WHERE user_id=$1 ORDER BY created_at`, [user.id]),
    pool.query(`SELECT ${sessionFields} FROM study_sessions s WHERE user_id=$1 AND ($2 OR NOT archived)
      ${filter ? "AND (strpos(lower(title),lower($3))>0 OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id=s.id AND m.user_id=s.user_id AND strpos(lower(m.content),lower($3))>0))" : ''}
      ORDER BY updated_at DESC`, sessionArguments),
    pool.query<Artifact>(`SELECT ${artifactFields} FROM artifacts WHERE user_id=$1 ORDER BY updated_at DESC`, [user.id]),
    pool.query(`SELECT ${materialFields} FROM materials WHERE user_id=$1 ORDER BY created_at DESC`, [user.id]),
    pool.query(`SELECT ${noteFields} FROM notes WHERE user_id=$1 ORDER BY updated_at DESC`, [user.id]),
    pool.query(`SELECT ${knowledgeFields} FROM concepts WHERE user_id=$1 ORDER BY due_at`, [user.id]),
    pool.query(`SELECT ${reviewFields} FROM card_reviews WHERE user_id=$1 ORDER BY due_at`, [user.id]),
  ]);
  return {
    user: viewAccount(user),
    settings: viewSettings(user),
    projects: projects.rows,
    sessions: sessions.rows,
    artifacts: artifacts.rows.map(publicArtifact),
    materials: materials.rows,
    notes: notes.rows,
    knowledge: knowledge.rows,
    reviews: reviews.rows,
    providers: await getAccountProviderCatalog(user.id),
    searchAvailable: isSearchAvailable(),
  };
}

export const workspaceEntry = Router();
workspaceEntry.get('/workspace', async (req, res) => {
  const filter = z.object({ q: z.string().max(160).optional(), archived: z.literal('true').optional() }).parse(req.query);
  const user = await existingAccount(req);
  if (!user) {
    throw new HttpError(401, 'Sign in or create an account to open a workspace.',
      guestWorkspacesEnabled() ? 'workspace_guest_available' : 'workspace_signed_out');
  }
  res.json(await snapshot(user, filter.q, filter.archived === 'true'));
});

export const workspaceRoutes = Router();

const projectInput = z.object({
  title,
  color: z.union([
    z.enum(['violet', 'blue', 'teal', 'pink', 'amber', 'green', 'orange', 'slate']),
    z.string().regex(/^#[\da-f]{6}$/i),
  ]).optional(),
});
workspaceRoutes.post('/projects', async (req, res) => {
  const { title, color } = projectInput.parse(req.body);
  const { rows: [project] } = await pool.query(
    `INSERT INTO projects(user_id,title,color) VALUES($1,$2,$3) RETURNING ${projectFields}`,
    [accountFrom(res).id, title, color ?? 'violet'],
  );
  res.status(201).json(project);
});

workspaceRoutes.patch('/projects/:id', async (req, res) => {
  const { title, color } = projectInput.partial().parse(req.body);
  const id = uuid.parse(req.params.id);
  const { rows: [project] } = await pool.query(
    `UPDATE projects SET title=COALESCE($3,title),color=COALESCE($4,color) WHERE id=$1 AND user_id=$2 RETURNING ${projectFields}`,
    [id, accountFrom(res).id, title ?? null, color ?? null],
  );
  if (!project) throw new HttpError(404, 'Project not found.');
  res.json(project);
});

workspaceRoutes.delete('/projects/:id', async (req, res) => {
  await pool.query('DELETE FROM projects WHERE id=$1 AND user_id=$2', [uuid.parse(req.params.id), accountFrom(res).id]);
  res.status(204).end();
});

workspaceRoutes.get('/sessions', async (req, res) => {
  const user = accountFrom(res);
  const { q, archived } = z.object({ q: z.string().max(160).optional(), archived: z.literal('true').optional() }).parse(req.query);
  const { rows } = await pool.query(`SELECT ${sessionFields} FROM study_sessions s WHERE user_id=$1 AND ($2 OR NOT archived)
    AND ($3::text IS NULL OR strpos(lower(title),lower($3))>0
      OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id=s.id AND m.user_id=s.user_id AND strpos(lower(m.content),lower($3))>0))
    ORDER BY updated_at DESC`, [user.id, archived === 'true', q?.trim() || null]);
  res.json(rows);
});

workspaceRoutes.post('/sessions', async (req, res) => {
  const user = accountFrom(res);
  const payload = z.object({
    mode: modeSchema.default('adaptive'),
    title: title.optional(),
    projectId: optionalId,
    parentSessionId: optionalId,
    temporary: z.boolean().default(false),
    clientSessionId: uuid.optional(),
  }).parse(req.body);
  const findExisting = async () => {
    const { rows: [existing] } = await pool.query(
      `SELECT ${sessionFields} FROM study_sessions WHERE id=$1 AND user_id=$2`, [payload.clientSessionId, user.id],
    );
    return existing;
  };
  if (payload.clientSessionId) {
    const existing = await findExisting();
    if (existing) { res.json(existing); return; }
  }
  const parent = payload.parentSessionId ? await ownedSession(payload.parentSessionId, user.id) : undefined;
  const project = payload.projectId === undefined ? parent?.projectId : payload.projectId;
  await ownedProject(project, user.id);
  const { rows: [session] } = await pool.query(
    // The primary key and the composite ownership key can both detect a concurrent retry.
    `INSERT INTO study_sessions(user_id,project_id,parent_session_id,title,mode,temporary,id)
      VALUES($1,$2,$3,$4,$5,$6,COALESCE($7::uuid,gen_random_uuid())) ON CONFLICT DO NOTHING RETURNING ${sessionFields}`,
    [user.id, project ?? null, parent?.id ?? null, payload.title ?? 'Untitled session', payload.mode, payload.temporary || parent?.temporary || false, payload.clientSessionId],
  );
  if (!session) {
    const existing = await findExisting();
    if (!existing) throw new HttpError(409, 'Could not recover this study session. Start a new session and try again.');
    res.json(existing);
    return;
  }
  res.status(201).json(session);
});

workspaceRoutes.get('/sessions/:id', async (req, res) => {
  const user = accountFrom(res);
  const session = await ownedSession(uuid.parse(req.params.id), user.id);
  const [messages, artifacts, materials, notes] = await Promise.all([
    pool.query(`SELECT ${messageFields} FROM messages WHERE session_id=$1 AND user_id=$2 ORDER BY created_at,id`, [session.id, user.id]),
    pool.query<Artifact>(`SELECT ${artifactFields} FROM artifacts WHERE session_id=$1 AND user_id=$2 ORDER BY updated_at`, [session.id, user.id]),
    pool.query(`SELECT ${materialFields} FROM materials WHERE user_id=$2 AND (session_id=$1 OR ($3::uuid IS NOT NULL AND project_id=$3 AND session_id IS NULL)) ORDER BY created_at DESC`, [session.id, user.id, session.projectId]),
    pool.query(`SELECT ${noteFields} FROM notes WHERE session_id=$1 AND user_id=$2 ORDER BY updated_at DESC`, [session.id, user.id]),
  ]);
  res.json({ session, messages: messages.rows, artifacts: artifacts.rows.map(publicArtifact), materials: materials.rows, notes: notes.rows });
});

workspaceRoutes.patch('/sessions/:id', async (req, res) => {
  const user = accountFrom(res);
  const id = uuid.parse(req.params.id);
  const payload = z.object({ title: title.optional(), mode: modeSchema.optional(), projectId: optionalId, archived: z.boolean().optional() }).parse(req.body);
  await ownedProject(payload.projectId, user.id);
  const session = await storageTransaction(async db => {
    const { rows: [updated] } = await db.query(
      `UPDATE study_sessions SET title=COALESCE($3,title),mode=COALESCE($4,mode),archived=COALESCE($5,archived),
        project_id=CASE WHEN $6 THEN $7::uuid ELSE project_id END,updated_at=now()
        WHERE id=$1 AND user_id=$2 RETURNING ${sessionFields}`,
      [id, user.id, payload.title ?? null, payload.mode ?? null, payload.archived ?? null, payload.projectId !== undefined, payload.projectId ?? null],
    );
    if (!updated) throw new HttpError(404, 'Study session not found.');
    if (payload.projectId !== undefined) {
      await db.query('UPDATE materials SET project_id=$3 WHERE session_id=$1 AND user_id=$2 AND project_id IS DISTINCT FROM $3', [id, user.id, updated.projectId]);
      await db.query('UPDATE notes SET project_id=$3 WHERE session_id=$1 AND user_id=$2 AND project_id IS DISTINCT FROM $3', [id, user.id, updated.projectId]);
    }
    return updated;
  });
  res.json(session);
});

workspaceRoutes.delete('/sessions/:id', async (req, res) => {
  const args = [uuid.parse(req.params.id), accountFrom(res).id];
  await storageTransaction(async db => {
    const { rows: [session] } = await db.query<{ project_id: string | null }>(
      'SELECT project_id FROM study_sessions WHERE id=$1 AND user_id=$2 FOR UPDATE', args,
    );
    if (!session) return;
    // Notes survive session deletion. Keep them in the project where the session last lived.
    await db.query('UPDATE notes SET project_id=$3 WHERE session_id=$1 AND user_id=$2 AND project_id IS DISTINCT FROM $3', [...args, session.project_id]);
    await db.query('DELETE FROM study_sessions WHERE id=$1 AND user_id=$2', args);
  });
  res.status(204).end();
});

workspaceRoutes.patch('/settings', async (req, res) => {
  const patch = settings.parse(req.body);
  const { rows: [user] } = await pool.query<Account>(
    "UPDATE users SET settings=settings || $2::jsonb WHERE id=$1 RETURNING id,email,name,settings",
    [accountFrom(res).id, JSON.stringify(patch)],
  );
  if (!user) throw new HttpError(404, 'Account not found.');
  res.json(viewSettings(user));
});

workspaceRoutes.get('/export', async (_req, res) => {
  const user = accountFrom(res);
  const [summary, messages, materials, evidence] = await Promise.all([
    snapshot(user, undefined, true),
    pool.query(`SELECT ${messageFields},session_id AS "sessionId" FROM messages WHERE user_id=$1 ORDER BY created_at,id`, [user.id]),
    pool.query(`SELECT ${materialFields},content FROM materials WHERE user_id=$1 ORDER BY created_at`, [user.id]),
    pool.query(
      `SELECT e.concept_id AS "conceptId",e.source_type AS "sourceType",e.source_id AS "sourceId",e.score,
        e.misconception,e.created_at AS "createdAt" FROM concept_evidence e JOIN concepts c ON c.id=e.concept_id
        WHERE c.user_id=$1 ORDER BY e.created_at`, [user.id],
    ),
  ]);
  const { providers, searchAvailable, ...data } = summary;
  res.attachment('study-ai-export.json').json({ exportedAt: new Date(), ...data, messages: messages.rows, materials: materials.rows, evidence: evidence.rows });
});

workspaceRoutes.delete('/account', async (_req, res) => {
  const deleted = await deleteAccountAfterSiwcRevocation(accountFrom(res).id);
  if (!deleted) {
    throw new HttpError(503, 'Account deletion paused because ChatGPT did not confirm every grant revocation. Retry, or revoke Study AI access in ChatGPT settings.');
  }
  res.clearCookie('study_session', cookieOptions).status(204).end();
});
