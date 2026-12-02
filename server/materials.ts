import { createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { isGuestAccount } from './auth.js';
import { accountFrom, HttpError, optionalId, ownedProject, ownedSession, title, uuid } from './http.js';
import { materialFields, noteFields, pool } from './db.js';
import { studyFileFormat, studyFileLimit, studyFileTypes } from '../shared/uploads';
import { extractMaterial, studyTextLimit } from './material-extract.js';

const maxBase64Length = Math.ceil(studyFileLimit / 3) * 4;
const noteInput = z.object({
  title,
  content: z.string().max(120_000).optional(),
  projectId: optionalId,
  sessionId: optionalId,
});

async function scope(userId: string, payload: { sessionId?: string | null; projectId?: string | null }) {
  if (payload.sessionId) {
    const session = await ownedSession(payload.sessionId, userId);
    return { sessionId: session.id, projectId: session.projectId };
  }
  const projectId = payload.projectId ?? null;
  await ownedProject(projectId, userId);
  return { sessionId: null, projectId };
}

export const materialRoutes = Router();
materialRoutes.post('/materials', async (req, res) => {
  const user = accountFrom(res);
  const payload = z.object({
    name: z.string().trim().min(1).max(200),
    mimeType: z.string().trim().min(1).max(100),
    content: z.string().max(studyFileLimit).optional(),
    base64: z.string().max(maxBase64Length).regex(/^[a-z0-9+/]+={0,2}$/i).optional(),
    projectId: optionalId,
    sessionId: optionalId,
    clientMaterialId: uuid.optional(),
  }).parse(req.body);
  const { projectId, sessionId } = await scope(user.id, payload);
  const format = studyFileFormat(payload.name, payload.mimeType);
  if (!format) throw new HttpError(415, 'Upload ' + studyFileTypes + '.');
  const uploadHash = payload.clientMaterialId ? createHash('sha256')
    .update(JSON.stringify([sessionId, sessionId ? null : projectId, payload.name, format.mimeType]))
    .update('\0').update(payload.content ?? '').update('\0').update(payload.base64 ?? '').digest('hex') : null;
  const findExisting = async () => {
    const { rows: [existing] } = await pool.query(
      `SELECT ${materialFields},upload_request_hash FROM materials WHERE id=$1 AND user_id=$2`, [payload.clientMaterialId, user.id],
    );
    if (!existing) return undefined;
    const { upload_request_hash, ...material } = existing;
    if (upload_request_hash !== uploadHash) {
      throw new HttpError(409, 'This upload belongs to a different study material. Attach the file again.');
    }
    return material;
  };
  if (payload.clientMaterialId) {
    const existing = await findExisting();
    if (existing) { res.json(existing); return; }
  }
  if (format.kind !== 'text' && !payload.base64) throw new HttpError(400, 'Send the original file for text extraction.');
  if (payload.content && Buffer.byteLength(payload.content, 'utf8') > studyFileLimit) {
    throw new HttpError(413, 'Study materials are limited to 5 MB.');
  }
  let content = format.kind === 'text' ? payload.content : undefined;
  if (!content && payload.base64) {
    const data = Buffer.from(payload.base64, 'base64');
    if (data.byteLength > studyFileLimit) throw new HttpError(413, 'Study materials are limited to 5 MB.');
    if (format.kind === 'text') {
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(data);
      } catch {
        throw new HttpError(422, 'Save this text file as UTF-8 and try again.');
      }
    } else {
      content = await extractMaterial({
        accountId: user.id,
        guestAddress: isGuestAccount(user) ? (req.ip ?? 'unknown') : null,
      }, format.kind, data, format.mimeType);
    }
  }
  const safeText = content?.replaceAll('\0', '').trim().slice(0, studyTextLimit);
  if (!safeText) throw new HttpError(422, 'The study file contains no readable text.');
  const { rows: [material] } = await pool.query(
    `INSERT INTO materials(user_id,session_id,project_id,name,mime_type,content,id,upload_request_hash)
      VALUES($1,$2,$3,$4,$5,$6,COALESCE($7::uuid,gen_random_uuid()),$8) ON CONFLICT (id) DO NOTHING RETURNING ${materialFields}`,
    [user.id, sessionId, projectId, payload.name, format.mimeType, safeText, payload.clientMaterialId, uploadHash],
  );
  if (!material) {
    const existing = await findExisting();
    if (!existing) throw new HttpError(409, 'Could not recover this upload. Attach the file again.');
    res.json(existing);
    return;
  }
  res.status(201).json(material);
});

materialRoutes.get('/materials/:id', async (req, res) => {
  const { rows: [material] } = await pool.query(
    `SELECT ${materialFields},content FROM materials WHERE id=$1 AND user_id=$2`,
    [uuid.parse(req.params.id), accountFrom(res).id],
  );
  if (!material) throw new HttpError(404, 'Study material not found.');
  res.json(material);
});
materialRoutes.delete('/materials/:id', async (req, res) => {
  await pool.query('DELETE FROM materials WHERE id=$1 AND user_id=$2', [uuid.parse(req.params.id), accountFrom(res).id]);
  res.status(204).end();
});

materialRoutes.post('/notes', async (req, res) => {
  const user = accountFrom(res);
  const payload = noteInput.parse(req.body);
  const { projectId, sessionId } = await scope(user.id, payload);
  const { rows: [note] } = await pool.query(
    `INSERT INTO notes(user_id,session_id,project_id,title,content) VALUES($1,$2,$3,$4,$5) RETURNING ${noteFields}`,
    [user.id, sessionId, projectId, payload.title, payload.content ?? ''],
  );
  res.status(201).json(note);
});
materialRoutes.get('/notes/:id', async (req, res) => {
  const { rows: [note] } = await pool.query(
    `SELECT ${noteFields} FROM notes WHERE id=$1 AND user_id=$2`,
    [uuid.parse(req.params.id), accountFrom(res).id],
  );
  if (!note) throw new HttpError(404, 'Note not found.');
  res.json(note);
});
materialRoutes.patch('/notes/:id', async (req, res) => {
  const { title, content } = noteInput.pick({ title: true, content: true }).partial().parse(req.body);
  const { rows: [note] } = await pool.query(
    `UPDATE notes SET title=COALESCE($3,title),content=COALESCE($4,content),updated_at=now()
      WHERE id=$1 AND user_id=$2 RETURNING ${noteFields}`,
    [uuid.parse(req.params.id), accountFrom(res).id, title ?? null, content ?? null],
  );
  if (!note) throw new HttpError(404, 'Note not found.');
  res.json(note);
});
materialRoutes.delete('/notes/:id', async (req, res) => {
  await pool.query('DELETE FROM notes WHERE id=$1 AND user_id=$2', [uuid.parse(req.params.id), accountFrom(res).id]);
  res.status(204).end();
});
