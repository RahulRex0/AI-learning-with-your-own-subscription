import { Router } from 'express';
import { z } from 'zod';
import { sessionFields, storageTransaction } from './db.js';
import { accountFrom, HttpError, ownedSession, uuid, type StudySession } from './http.js';

type Turn = { id: string; role: 'user' | 'assistant'; content: string; created_at: string };

export const branchRoutes = Router();

branchRoutes.post('/sessions/:id/branches', async (req, res) => {
  const user = accountFrom(res);
  const parent = await ownedSession(uuid.parse(req.params.id), user.id);
  const { messageId, operation } = z.object({ messageId: uuid, operation: z.enum(['edit', 'retry']) }).parse(req.body);
  const result = await storageTransaction(async db => {
    const { rows: [selected] } = await db.query<Turn>(`
      SELECT id,role,content,created_at::text FROM messages
      WHERE id=$1 AND session_id=$2 AND user_id=$3`, [messageId, parent.id, user.id]);
    if (!selected) throw new HttpError(404, 'This message could not be found.');
    if (selected.role !== (operation === 'edit' ? 'user' : 'assistant')) {
      throw new HttpError(422, 'Choose a message that matches this branch action.');
    }
    let prompt = selected;
    if (operation === 'retry') {
      const { rows: [previous] } = await db.query<Turn>(`
        SELECT id,role,content,created_at::text FROM messages WHERE session_id=$1 AND user_id=$2 AND role='user'
          AND (messages.created_at,id)<($3::timestamptz,$4::uuid)
        ORDER BY messages.created_at DESC,id DESC LIMIT 1`, [parent.id, user.id, selected.created_at, selected.id]);
      if (!previous) throw new HttpError(422, 'This response has no learner message to retry.');
      prompt = previous;
    }

    const title = ((operation === 'edit' ? 'Edit of ' : 'Retry of ') + parent.title).slice(0, 120);
    const { rows: [session] } = await db.query<StudySession>(`
      INSERT INTO study_sessions(user_id,project_id,parent_session_id,title,mode,temporary,branch_snapshot)
      VALUES($1,$2,$3,$4,$5,$6,true) RETURNING ${sessionFields}`,
      [user.id, parent.projectId, parent.id, title, parent.mode, parent.temporary],
    );
    // Reuse only the transcript prefix. Interactive items and mastery evidence stay linked to their original turns.
    await db.query(`
      INSERT INTO messages(session_id,user_id,role,content,activity,provider,model,prompt_version,interaction_intent,created_at)
      SELECT $1,user_id,role,content,activity,provider,model,prompt_version,interaction_intent,created_at
      FROM messages WHERE session_id=$2 AND user_id=$3 AND (created_at,id)<($4::timestamptz,$5::uuid)
      ORDER BY created_at,id`, [session.id, parent.id, user.id, prompt.created_at, prompt.id],
    );
    const draft = prompt.content === 'Next question' ? 'Give me a new quiz question about the topic we have been studying.' : prompt.content;
    return { session, prompt: draft };
  });
  res.status(201).json(result);
});
