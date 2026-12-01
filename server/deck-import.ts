import { Router } from 'express';
import { z } from 'zod';
import { componentSchema, flashcardSchema, type Flashcard } from '../shared/protocol.js';
import { artifactFields, sessionFields, storageTransaction } from './db.js';
import { accountFrom, HttpError, optionalId, ownedProject, title, type StudySession } from './http.js';
import type { Artifact } from './learning.js';

const maxCards = 24;
const deckInput = z.object({
  text: z.string().max(90_000),
  title: title.optional(),
  projectId: optionalId,
});

export function parseDeckTsv(text: string): Flashcard[] {
  const cards: Flashcard[] = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  let firstRow = true;

  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const columns = line.split('\t').map(column => column.trim());
    const [front, back] = columns;
    const isHeader = firstRow && columns.length === 2 && front.toLowerCase() === 'front' && back.toLowerCase() === 'back';
    firstRow = false;
    if (isHeader) continue;
    if (cards.length === maxCards) throw new HttpError(422, 'Import up to 24 cards at a time.');
    if (columns.length !== 2 || line.includes('\u0000')) {
      throw new HttpError(422, `Line ${index + 1} needs exactly two tab-separated fields.`);
    }
    const card = flashcardSchema.safeParse({ front, back });
    if (!card.success) throw new HttpError(422, `Line ${index + 1} needs a front and back of up to 1,800 characters each.`);
    cards.push(card.data);
  }
  if (!cards.length) throw new HttpError(422, 'This file contains no flashcards.');
  return cards;
}

export const deckImportRoutes = Router();
deckImportRoutes.post('/decks/import', async (req, res) => {
  const user = accountFrom(res);
  const input = deckInput.parse(req.body);
  const deckTitle = input.title ?? 'Imported flashcards';
  const cards = parseDeckTsv(input.text);
  const component = componentSchema.parse({ type: 'flashcards', title: deckTitle, cards });
  await ownedProject(input.projectId, user.id);

  const result = await storageTransaction(async db => {
    const { rows: [session] } = await db.query<StudySession>(
      `INSERT INTO study_sessions(user_id,project_id,title,mode)
       VALUES($1,$2,$3,'flashcards') RETURNING ${sessionFields}`,
      [user.id, input.projectId ?? null, deckTitle],
    );
    const { rows: [message] } = await db.query<{ id: string }>(
      "INSERT INTO messages(session_id,user_id,role,content) VALUES($1,$2,'user',$3) RETURNING id",
      [session.id, user.id, `Imported ${cards.length} flashcard${cards.length === 1 ? '' : 's'} from TSV.`],
    );
    const { rows: [artifact] } = await db.query<Artifact>(
      `INSERT INTO artifacts(message_id,session_id,user_id,component)
       VALUES($1,$2,$3,$4) RETURNING ${artifactFields}`,
      [message.id, session.id, user.id, component],
    );
    return { session, artifact };
  });
  res.status(201).json(result);
});
