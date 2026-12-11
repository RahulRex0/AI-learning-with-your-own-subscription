import type { Response } from 'express';
import { z } from 'zod';
import { workspaceTitleLimit } from '../shared/protocol.js';
import type { Account } from './auth.js';
import { pool, sessionFields } from './db.js';

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string, readonly details?: Record<string, number>) {
    super(message);
  }
}

export function storageLimitError(error: unknown) {
  if (!(error instanceof Error) || !('code' in error)) return;
  if (error.code === 'P5101') return new HttpError(409, 'Your workspace storage is full. Delete items to make room.', 'workspace_storage_full');
  if (error.code === 'P5102') return new HttpError(507, 'Study AI is at its storage limit. Contact the instance operator.', 'instance_storage_full');
  if (error.code === 'P5103') return new HttpError(503, 'Study AI is at its account capacity. Contact the instance operator.', 'instance_accounts_full');
}

export const uuid = z.string().uuid();
export const title = z.string().trim().min(1).max(workspaceTitleLimit);
export const optionalId = uuid.nullable().optional();

export function accountFrom(res: Response): Account {
  return res.locals.account;
}

export async function ownedProject(id: string | null | undefined, userId: string) {
  if (id && !(await pool.query('SELECT 1 FROM projects WHERE id=$1 AND user_id=$2', [id, userId])).rowCount) {
    throw new HttpError(404, 'Project not found.');
  }
}

export type StudySession = {
  id: string;
  projectId: string | null;
  parentSessionId: string | null;
  title: string;
  mode: import('../shared/protocol.js').Mode;
  archived: boolean;
  temporary: boolean;
  branchSnapshot: boolean;
  updatedAt: string;
};

export async function ownedSession(id: string, userId: string) {
  const { rows: [session] } = await pool.query<StudySession>(
    `SELECT ${sessionFields} FROM study_sessions WHERE id=$1 AND user_id=$2`,
    [id, userId],
  );
  if (!session) throw new HttpError(404, 'Study session not found.');
  return session;
}
