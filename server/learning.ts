import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { artifactContentRevision, artifactEditSchema, artifactRevision } from '../shared/artifact-edit.js';
import type { Component, Assessment } from '../shared/protocol.js';
import { quizOutcomeSchema, quizRunSchema, type QuizOutcome, type QuizSummary } from '../shared/quiz.js';
import { artifactFields, evidenceFields, knowledgeFields, pool, reviewFields, storageTransaction, type Database } from './db.js';
import { diagnostic } from './diagnostics.js';
import { accountFrom, HttpError, uuid } from './http.js';
import { completedQuizOutcome, quizMasteryScore, rubricScores } from './quiz-policy.js';
import { adaptiveAttemptsFor, adaptiveCheckpointSchema, type TeachingPurpose } from './teaching-policy.js';

export type Artifact = {
  id: string;
  sessionId: string;
  messageId: string;
  component: Component;
  state: Record<string, unknown>;
  stateVersion: number;
  updatedAt: string;
};

export function publicArtifact(artifact: Artifact): Artifact {
  if (artifact.component.type !== 'quiz') return artifact;
  const { correctIndex, explanation, hints, hint, ...component } = artifact.component;
  const { adaptiveFeedback, ...state } = artifact.state;
  return { ...artifact, component, state };
}

export async function learningMemoryEnabled(db: Database, userId: string): Promise<boolean> {
  const { rows: [account] } = await db.query<{ enabled: boolean }>(`
    SELECT settings->'memoryEnabled' IS DISTINCT FROM 'false'::jsonb AS enabled
    FROM users WHERE id=$1 FOR SHARE`, [userId]);
  return account?.enabled === true;
}

export async function resolveConcept(
  db: Database,
  userId: string,
  projectId: string | null,
  concept: string,
  preferredId?: string,
): Promise<string> {
  if (preferredId) {
    const { rows: [preferred] } = await db.query<{ id: string }>(`
      SELECT id FROM concepts WHERE id=$1 AND user_id=$2 AND project_id IS NOT DISTINCT FROM $3`,
      [preferredId, userId, projectId],
    );
    if (preferred) return preferred.id;
  }
  const normalized = concept.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
  const scope = [userId, projectId, normalized];
  const { rows: [created] } = await db.query<{ id: string }>(`
    INSERT INTO concepts(user_id,project_id,normalized,concept,mastery)
    VALUES($1,$2,$3,$4,0)
    ON CONFLICT(user_id,project_id,normalized) DO NOTHING
    RETURNING id`,
    [...scope, concept],
  );
  if (created) return created.id;
  const { rows: [existing] } = await db.query<{ id: string }>(`
    SELECT id FROM concepts WHERE user_id=$1 AND project_id IS NOT DISTINCT FROM $2 AND normalized=$3`, scope);
  if (!existing) throw new HttpError(409, 'This concept just changed. Try again.');
  return existing.id;
}

type QuizEvidence = {
  conceptId?: string;
  purpose: TeachingPurpose;
  outcome: Exclude<QuizOutcome, 'revealed' | 'skipped'>;
  hintCount: number;
  attempts: number;
  question: string;
  verificationDueAt?: string;
  missedCriterion?: string;
};

type MasteryState = {
  status: 'unassessed' | 'practicing' | 'provisional' | 'verified';
  cycle: number;
  verificationDueAt: Date | null;
  reviewDue: boolean;
  assessed: boolean;
  seenItem: boolean;
};

const firstVerificationDays = 7;
const repeatVerificationDays = 30;

function questionKey(question: string) {
  const normalized = question.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim().replace(/[.?!]+$/u, '');
  return createHash('sha256').update(normalized).digest('hex');
}

async function previouslyShownUnscoredQuestion(db: Database, userId: string, conceptId: string, sourceId: string, itemKey: string) {
  // A reveal or skip exposes the question without adding a graded evidence row.
  const { rows } = await db.query<{ question: string | null }>(`
    SELECT a.component->>'question' AS question
    FROM artifacts a JOIN study_sessions s ON s.id=a.session_id AND s.user_id=a.user_id
    WHERE a.user_id=$1 AND a.id<>$2 AND NOT s.temporary AND a.component->>'type'='quiz'
      AND a.state->'adaptive'->>'conceptId'=$3 AND a.state->>'quizOutcome' IN ('revealed','skipped')`,
    [userId, sourceId, conceptId]);
  return rows.some(({ question }) => question !== null && questionKey(question) === itemKey);
}

export async function recordAssessment(
  db: Database,
  userId: string,
  projectId: string | null,
  sourceType: 'tutor' | 'card' | 'quiz',
  sourceId: string,
  { concept, score, misconception, missedCriterion }: Assessment,
  evidence?: QuizEvidence,
) {
  const conceptId = await resolveConcept(db, userId, projectId, concept, evidence?.conceptId);
  const itemKey = evidence ? questionKey(evidence.question) : null;
  const { rows: [current] } = await db.query<MasteryState>(`
    SELECT mastery_status AS status, mastery_cycle AS cycle, verification_due_at AS "verificationDueAt",
      COALESCE(verification_due_at<=now(),false) AS "reviewDue",
      EXISTS (SELECT 1 FROM concept_evidence WHERE concept_id=c.id AND source_type<>'card') AS assessed,
      EXISTS (SELECT 1 FROM concept_evidence WHERE concept_id=c.id AND item_key=$2) AS "seenItem"
    FROM concepts c WHERE c.id=$1 FOR UPDATE OF c`, [conceptId, itemKey]);
  if (!current) throw new HttpError(409, 'This concept just changed. Try again.');

  const outcome = evidence?.outcome === 'independent' && (evidence.hintCount > 0 || evidence.attempts > 1)
    ? 'supported' : evidence?.outcome;
  const { rowCount } = await db.query(`
    INSERT INTO concept_evidence(concept_id,source_type,source_id,score,misconception,purpose,outcome,
      hint_count,attempts,item_key,missed_criterion,mastery_cycle,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,clock_timestamp())
    ON CONFLICT(source_id) WHERE source_type='quiz' AND purpose IS NOT NULL DO NOTHING`,
    [conceptId, sourceType, sourceId, score, misconception ?? null, evidence?.purpose, outcome,
      evidence?.hintCount, evidence?.attempts, itemKey, evidence?.missedCriterion ?? missedCriterion, evidence ? current.cycle : null],
  );
  if (!rowCount) return;

  if (sourceType === 'card') {
    await db.query('UPDATE concepts SET evidence_count=evidence_count+1, updated_at=now() WHERE id=$1', [conceptId]);
    return;
  }

  let status = current.status === 'unassessed' ? 'practicing' : current.status;
  let cycle = current.cycle;
  let reviewInterval: number | null | undefined;
  const matchesReview = current.verificationDueAt?.toISOString() === evidence?.verificationDueAt;
  if (evidence?.purpose === 'delayed' && current.reviewDue && matchesReview) {
    if (outcome === 'independent') {
      if (!current.seenItem && itemKey && !await previouslyShownUnscoredQuestion(db, userId, conceptId, sourceId, itemKey)) {
        status = 'verified';
        reviewInterval = repeatVerificationDays;
      }
    } else {
      status = 'practicing';
      reviewInterval = null;
      cycle += 1;
    }
  } else if (evidence && evidence.purpose !== 'delayed' && outcome === 'independent' && status === 'practicing') {
    const { rows: [progress] } = await db.query<{ ready: boolean }>(`
      WITH first_attempts AS (
        SELECT DISTINCT ON (item_key) purpose,outcome
        FROM concept_evidence WHERE concept_id=$1 AND mastery_cycle=$2 AND item_key IS NOT NULL
        ORDER BY item_key,created_at,id
      )
      SELECT count(*) >= 2 AND COALESCE(bool_or(purpose='transfer'),false) AS ready
      FROM first_attempts WHERE outcome='independent' AND purpose<>'delayed'`, [conceptId, cycle]);
    if (progress?.ready) {
      status = 'provisional';
      reviewInterval = firstVerificationDays;
    }
  }

  await db.query(`
    UPDATE concepts SET
      mastery=CASE WHEN $2::boolean THEN LEAST(100, GREATEST(0, mastery * 0.65 + $3::real * 0.35)) ELSE $3::real END,
      evidence_count=evidence_count+1,
      misconception=CASE WHEN $3>=85 AND mastery>=70 THEN NULL ELSE COALESCE($4,misconception) END,
      due_at=now() + ($5::integer * interval '1 day'),
      mastery_status=$6,
      mastery_cycle=$7,
      verification_due_at=CASE WHEN $8 THEN now() + ($9::integer * interval '1 day') ELSE verification_due_at END,
      updated_at=now()
    WHERE id=$1`,
    [conceptId, current.assessed, score, misconception ?? null, score >= 85 ? 7 : score >= 65 ? 3 : 1, status, cycle,
      reviewInterval !== undefined, reviewInterval ?? null],
  );
}

const reviewRating = z.enum(['again', 'hard', 'good', 'easy']);
type Rating = z.infer<typeof reviewRating>;
interface ReviewState { interval_days: number; ease: number; repetitions: number }

export function reviewSchedule(rating: Rating, previous?: ReviewState, at = Date.now()) {
  const priorInterval = previous?.interval_days ?? 0;
  const priorEase = previous?.ease ?? 2.5;
  const repetitions = previous?.repetitions ?? 0;
  // A modified SM-2 interval schedule with a short relearning step.
  const quality = { again: 1, hard: 3, good: 4, easy: 5 }[rating];
  const ease = Math.max(1.3, Math.min(5, priorEase + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02))));
  const interval = {
    again: 0,
    hard: Math.max(1, Math.round(priorInterval * 1.2)),
    good: repetitions === 0 ? 1 : repetitions === 1 ? 6 : Math.max(priorInterval + 1, Math.round(priorInterval * priorEase)),
    easy: repetitions === 0 ? 4 : Math.max(priorInterval + 2, Math.round(priorInterval * priorEase * 1.3)),
  }[rating];
  const delay = rating === 'again' ? 10 * 60_000 : Math.min(interval, 3650) * 86_400_000;
  return { dueAt: new Date(at + delay), interval: Math.min(interval, 3650), ease, repetitions: rating === 'again' ? 0 : repetitions + 1 };
}

const patchState = z.object({
  revision: artifactContentRevision.optional(),
  stateVersion: z.number().int().min(0).max(2_147_483_647),
  state: z.object({
    index: z.number().int().min(0).max(100).optional(),
    revealed: z.boolean().optional(),
    expanded: z.union([z.boolean(), z.number().int(), z.string().max(140), z.array(z.union([z.number().int(), z.string().max(140)])).max(24)]).nullable().optional(),
    completed: z.union([z.array(z.union([z.number().int(), z.string().max(140)])).max(24), z.record(z.string(), z.boolean())]).optional(),
    parameters: z.record(z.string().max(40), z.number().min(-1e9).max(1e9)).optional(),
    selected: z.union([z.number().int(), z.string().max(140)]).nullable().optional(),
    cursor: z.number().int().min(0).max(100).optional(),
    choice: z.number().int().min(0).max(5).nullable().optional(),
    draft: z.string().max(6000).optional(),
    point: z.number().int().min(0).max(100).nullable().optional(),
    concept: z.string().max(140).nullable().optional(),
  }),
});

const quizState = z.object({
  attempts: z.number().int().min(0).default(0),
  hintCount: z.number().int().min(0).default(0),
  hint: z.string().optional(),
  answer: z.number().int().optional(),
  feedback: z.string().optional(),
  correct: z.boolean().optional(),
  done: z.boolean().optional(),
  correctIndex: z.number().int().optional(),
  canHint: z.boolean().optional(),
});

async function lockedArtifact(db: Database, id: string, userId: string) {
  const { rows: [artifact] } = await db.query<Artifact & { projectId: string | null; temporary: boolean }>(`
    SELECT a.id,a.session_id AS "sessionId",a.message_id AS "messageId",a.component,a.state,a.state_version AS "stateVersion",
      a.updated_at AS "updatedAt",s.project_id AS "projectId",s.temporary
    FROM artifacts a JOIN study_sessions s ON s.id=a.session_id
    WHERE a.id=$1 AND a.user_id=$2 FOR UPDATE OF a`,
    [id, userId],
  );
  if (!artifact) throw new HttpError(404, 'Learning activity not found.');
  return artifact;
}

export const learningRoutes = Router();

const staleArtifactMessage = 'This activity changed in another tab. Reopen it and try again.';

function requireRevision(artifact: Artifact, revision = 0) {
  if (artifactRevision(artifact.state) !== revision) throw new HttpError(409, staleArtifactMessage);
}

function alignEditedRows<T>(
  existing: T[],
  edits: { originalIndex?: number; item: T }[],
  same: (left: T, right: T) => boolean = isDeepStrictEqual,
) {
  const positions = new Map<number, number>();
  const unchanged = new Map<number, number>();
  const items = edits.map(({ originalIndex, item }, index) => {
    if (originalIndex === undefined) return item;
    if (originalIndex >= existing.length || positions.has(originalIndex)) {
      throw new HttpError(422, 'Each original item reference must be valid and unique.');
    }
    positions.set(originalIndex, index);
    if (same(existing[originalIndex], item)) unchanged.set(originalIndex, index);
    return item;
  });
  return { items, positions, unchanged };
}

type Milestone = Extract<Component, { type: 'roadmap' }>['steps'][number];

function remapPrerequisites(previous: Milestone[], steps: Milestone[], positions: Map<number, number>) {
  const titleCounts = new Map<string, number>();
  for (const { title } of previous) titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  const replacements = new Map<string, string>();
  previous.forEach(({ title }, index) => {
    const position = positions.get(index);
    if (titleCounts.get(title) === 1 && position !== undefined) replacements.set(title, steps[position].title);
  });
  return steps.map(step => step.prerequisites?.length
    ? { ...step, prerequisites: step.prerequisites.map(name => replacements.get(name) ?? name) }
    : step);
}

function savedIndex(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isInteger(value) ? value : fallback;
}

interface StoredReview extends ReviewState { card_index: number; due_at: Date; last_rating: Rating; updated_at: Date }

async function remapReviews(db: Database, id: string, userId: string, unchanged: Map<number, number>) {
  const { rows } = await db.query<StoredReview>(
    'SELECT card_index,due_at,interval_days,ease,last_rating,repetitions,updated_at FROM card_reviews WHERE artifact_id=$1 AND user_id=$2',
    [id, userId],
  );
  const reviews = rows.flatMap(review => {
    const index = unchanged.get(review.card_index);
    return index === undefined ? [] : [{ ...review, card_index: index }];
  });
  if (reviews.length !== rows.length || rows.some(row => unchanged.get(row.card_index) !== row.card_index)) {
    await db.query('DELETE FROM card_reviews WHERE artifact_id=$1 AND user_id=$2', [id, userId]);
    await db.query(`
      INSERT INTO card_reviews (artifact_id,user_id,card_index,due_at,interval_days,ease,last_rating,repetitions,updated_at)
      SELECT $1,$2,card_index,due_at,interval_days,ease,last_rating,repetitions,updated_at
      FROM jsonb_to_recordset($3::jsonb) AS review(
        card_index integer,due_at timestamptz,interval_days integer,ease real,last_rating text,repetitions integer,updated_at timestamptz
      )`, [id, userId, JSON.stringify(reviews)]);
  }
  return Object.fromEntries(reviews.map(review => [review.card_index, { dueAt: review.due_at, interval: review.interval_days }]));
}

learningRoutes.patch('/artifacts/:id/content', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const user = accountFrom(res);
  const edit = artifactEditSchema.parse(req.body);
  const result = await storageTransaction(async db => {
    const artifact = await lockedArtifact(db, id, user.id);
    requireRevision(artifact, edit.revision);
    const state: Artifact['state'] = { ...artifact.state, contentRevision: edit.revision + 1 };
    let component: Component;
    if (edit.type === 'flashcards' && artifact.component.type === 'flashcards') {
      const { items, positions, unchanged } = alignEditedRows(
        artifact.component.cards, edit.cards.map(({ originalIndex, ...item }) => ({ originalIndex, item })),
      );
      const currentIndex = savedIndex(state.index, 0);
      state.schedule = await remapReviews(db, id, user.id, unchanged);
      state.index = positions.get(currentIndex) ?? 0;
      state.revealed = unchanged.has(currentIndex) && state.revealed === true;
      component = { type: edit.type, title: edit.title, cards: items };
    } else if (edit.type === 'roadmap' && artifact.component.type === 'roadmap') {
      const { items, positions, unchanged } = alignEditedRows(
        artifact.component.steps, edit.steps.map(({ originalIndex, ...item }) => ({ originalIndex, item })),
        (left, right) => left.description === right.description && left.concept === right.concept &&
          isDeepStrictEqual(left.prerequisites ?? [], right.prerequisites ?? []),
      );
      const completed = Array.isArray(state.completed) ? state.completed : [];
      state.completed = completed.flatMap(previousIndex => {
        const index = unchanged.get(savedIndex(previousIndex, -1));
        return index === undefined ? [] : [index];
      }).sort((left, right) => left - right);
      state.expanded = positions.get(savedIndex(state.expanded, 0)) ?? -1;
      component = { type: edit.type, title: edit.title, steps: remapPrerequisites(artifact.component.steps, items, positions) };
    } else {
      throw new HttpError(422, 'This activity cannot be edited in that format.');
    }

    const { rows: [saved] } = await db.query<Artifact>(`
      UPDATE artifacts SET component=$3,state=$4,updated_at=now()
      WHERE id=$1 AND user_id=$2 RETURNING ${artifactFields}`,
      [id, user.id, JSON.stringify(component), JSON.stringify(state)],
    );
    return saved;
  });
  res.json(result);
});

learningRoutes.patch('/artifacts/:id', async (req, res) => {
  const user = accountFrom(res);
  const id = uuid.parse(req.params.id);
  const { state, revision = 0, stateVersion } = patchState.parse(req.body);
  const correlationId = randomUUID();
  const { rows: [artifact] } = await pool.query<Artifact>(`
    UPDATE artifacts SET state=state || $3::jsonb,updated_at=now()
    WHERE id=$1 AND user_id=$2 AND COALESCE(state->>'contentRevision','0')=$4 AND state_version=$5
    RETURNING ${artifactFields}`, [id, user.id, JSON.stringify(state), String(revision), stateVersion]);
  if (!artifact) {
    const { rows: [current] } = await pool.query<Artifact>(
      `SELECT ${artifactFields} FROM artifacts WHERE id=$1 AND user_id=$2`, [id, user.id],
    );
    if (!current) throw new HttpError(404, 'Learning activity not found.');
    diagnostic('artifact_save', {
      correlationId,
      errorCode: 'artifact_state_conflict',
      saveConflict: artifactRevision(current.state) === revision ? 'stale_state' : 'stale_content',
    });
    res.status(409).json({ error: staleArtifactMessage, code: 'artifact_state_conflict', artifact: publicArtifact(current) });
    return;
  }
  diagnostic('artifact_save', { correlationId, saveConflict: 'saved' });
  res.json(publicArtifact(artifact));
});

learningRoutes.post('/artifacts/:id/review', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { cardIndex, rating, revision } = z.object({
    cardIndex: z.number().int().min(0).max(23), rating: reviewRating, revision: artifactContentRevision.optional(),
  }).parse(req.body);
  const user = accountFrom(res);
  const result = await storageTransaction(async (db) => {
    const artifact = await lockedArtifact(db, id, user.id);
    requireRevision(artifact, revision);
    const card = artifact.component.type === 'flashcards' ? artifact.component.cards[cardIndex] : undefined;
    if (!card) throw new HttpError(404, 'Flashcard not found.');
    const { rows: [previous] } = await db.query<ReviewState & { updated_at: Date; last_rating: Rating }>(
      'SELECT interval_days,ease,repetitions,last_rating,updated_at FROM card_reviews WHERE artifact_id=$1 AND card_index=$2',
      [id, cardIndex],
    );
    if (previous?.last_rating === rating && Date.now() - previous.updated_at.getTime() < 1500) {
      const { rows: [review] } = await db.query(`SELECT ${reviewFields} FROM card_reviews WHERE artifact_id=$1 AND card_index=$2`, [id, cardIndex]);
      return review;
    }
    const schedule = reviewSchedule(rating, previous);
    const { rows: [review] } = await db.query(
      `INSERT INTO card_reviews(artifact_id,user_id,card_index,due_at,interval_days,ease,last_rating,repetitions)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(artifact_id,card_index) DO UPDATE SET
        due_at=excluded.due_at,interval_days=excluded.interval_days,ease=excluded.ease,
        last_rating=excluded.last_rating,repetitions=excluded.repetitions,updated_at=now()
        RETURNING ${reviewFields}`,
      [id, user.id, cardIndex, schedule.dueAt, schedule.interval, schedule.ease, rating, schedule.repetitions],
    );
    await db.query(
      `UPDATE artifacts SET state=jsonb_set(state, '{schedule}', COALESCE(state->'schedule','{}'::jsonb) || $3::jsonb),updated_at=now() WHERE id=$1 AND user_id=$2`,
      [id, user.id, JSON.stringify({ [cardIndex]: { dueAt: schedule.dueAt, interval: schedule.interval } })],
    );
    if (card.concept && !artifact.temporary && user.settings.memoryEnabled !== false && await learningMemoryEnabled(db, user.id)) {
      const score = { again: 20, hard: 50, good: 75, easy: 90 }[rating];
      await recordAssessment(db, user.id, artifact.projectId, 'card', id, { concept: card.concept, score });
    }
    return review;
  });
  res.json(result);
});

learningRoutes.post('/artifacts/:id/quiz', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { action, answer } = z.object({ action: z.enum(['hint', 'answer', 'reveal', 'skip']), answer: z.number().int().min(0).max(5).optional() }).parse(req.body);
  const user = accountFrom(res);
  const result = await storageTransaction(async (db) => {
    const artifact = await lockedArtifact(db, id, user.id);
    const item = artifact.component;
    if (item.type !== 'quiz') throw new HttpError(404, 'Quiz question not found.');
    const state = quizState.parse(artifact.state);
    if (state.done) return publicArtifact(artifact);
    const adaptive = adaptiveCheckpointSchema.safeParse(artifact.state.adaptive).data;

    const hints = (item.hints?.length ? item.hints : item.hint ? [item.hint] : []);
    state.canHint = state.hintCount < Math.max(1, hints.length);
    let score: number | undefined;
    if (action === 'hint') {
      const hint = hints[state.hintCount];
      if (hint) {
        state.hintCount += 1;
        state.hint = hint;
      } else if (!state.hint) {
        state.hint = item.options.length
          ? 'Identify the main concept the question is testing, then compare each choice to it.'
          : 'Identify the main concept and write one sentence about how it applies to the question.';
        state.hintCount = 1;
      }
      state.feedback = undefined;
      state.canHint = state.hintCount < Math.max(1, hints.length);
    } else if (action === 'skip') {
      state.done = true;
      state.correct = false;
      state.feedback = 'Question skipped.';
    } else if (action === 'reveal') {
      if (item.correctIndex === undefined && !item.explanation) throw new HttpError(422, 'Ask the tutor for feedback on this open-ended question.');
      state.done = true;
      state.correct = false;
      state.correctIndex = item.correctIndex;
      state.feedback = item.explanation ?? 'The correct answer is highlighted.';
    } else {
      if (answer === undefined || answer >= item.options.length || item.correctIndex === undefined) {
        throw new HttpError(422, 'Choose an answer from this question’s options or send an open-ended answer to the tutor.');
      }
      state.answer = answer;
      state.attempts += 1;
      state.correct = answer === item.correctIndex;
      if (state.correct || state.attempts >= (adaptive ? adaptiveAttemptsFor(adaptive.purpose) : 3)) {
        state.done = true;
        state.correctIndex = item.correctIndex;
        state.feedback = item.explanation ?? (state.correct ? 'Correct.' : 'The correct answer is highlighted.');
      } else {
        state.feedback = 'That choice misses the target. Use a hint or try another answer.';
      }
      if (state.done) score = state.correct ? rubricScores.correct : rubricScores.incorrect;
    }

    const usedSupport = state.hintCount > 0 || state.attempts > 1;
    const assessedOutcome = score === undefined ? undefined : completedQuizOutcome(score, usedSupport);
    const quizOutcome = state.done && (adaptive || quizRunSchema.safeParse(artifact.state.quizRun).success)
      ? action === 'reveal' ? 'revealed' : action === 'skip' ? 'skipped' : assessedOutcome
      : undefined;
    const { rows: [saved] } = await db.query<Artifact>(
      `UPDATE artifacts SET state=$3,updated_at=now() WHERE id=$1 AND user_id=$2 RETURNING ${artifactFields}`,
      [id, user.id, { ...artifact.state, ...state, feedback: state.feedback, ...(quizOutcome ? { quizOutcome } : {}) }],
    );
    const concept = item.concept ?? (adaptive ? item.title : undefined);
    if (concept && score !== undefined && assessedOutcome && !artifact.temporary && user.settings.memoryEnabled !== false
      && await learningMemoryEnabled(db, user.id)) {
      await recordAssessment(db, user.id, artifact.projectId, 'quiz', id, {
        concept,
        score: quizMasteryScore(score, usedSupport),
        misconception: !adaptive && score < 60 && answer !== undefined ? ('Selected ' + item.options[answer]).slice(0, 380) : undefined,
      }, {
        conceptId: adaptive?.conceptId,
        purpose: adaptive?.purpose ?? 'practice',
        outcome: assessedOutcome,
        hintCount: state.hintCount,
        attempts: state.attempts,
        question: item.question,
        verificationDueAt: adaptive?.verificationDueAt,
      });
    }
    return publicArtifact(saved);
  });
  res.json({ artifact: result });
});

learningRoutes.get('/artifacts/:id/quiz-summary', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { id: userId } = accountFrom(res);
  const { rows: [final] } = await pool.query<Artifact>(
    `SELECT ${artifactFields} FROM artifacts WHERE id=$1 AND user_id=$2 AND component->>'type'='quiz'`, [id, userId]);
  if (!final) throw new HttpError(404, 'Quiz question not found.');
  const run = quizRunSchema.safeParse(final.state.quizRun).data;
  if (!run || run.options.length === null || run.number !== run.options.length || final.state.done !== true) {
    throw new HttpError(409, 'Finish the last question to view this quiz summary.');
  }
  const { rows } = await pool.query<Artifact>(`
    SELECT ${artifactFields} FROM artifacts WHERE session_id=$1 AND user_id=$2
      AND component->>'type'='quiz' AND state->'quizRun'->>'id'=$3 LIMIT 21`, [final.sessionId, userId, run.id]);
  const summary: QuizSummary = {
    total: run.options.length, independent: 0, supported: 0, partial: 0, incorrect: 0, revealed: 0, skipped: 0,
    strengths: [], review: [], nextStep: '',
  };
  const questions = rows.flatMap(({ state, component }) => {
    const number = quizRunSchema.safeParse(state.quizRun).data?.number;
    const outcome = quizOutcomeSchema.safeParse(state.quizOutcome).data;
    if (!number || !outcome || state.done !== true || component.type !== 'quiz') return [];
    return [{ number, outcome, concept: component.concept ?? component.title }];
  }).sort((a, b) => a.number - b.number);
  if (questions.length !== summary.total || questions.some(({ number }, index) => number !== index + 1)) {
    throw new HttpError(409, 'The quiz is missing a completed question.');
  }
  const strengths = new Map<string, string>();
  const review = new Map<string, string>();
  for (const { outcome, concept } of questions) {
    summary[outcome] += 1;
    const normalized = concept.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
    const concepts = outcome === 'independent' ? strengths : review;
    if (!concepts.has(normalized)) concepts.set(normalized, concept);
  }
  summary.strengths = [...strengths].filter(([concept]) => !review.has(concept)).map(([, concept]) => concept).slice(0, 8);
  summary.review = [...review.values()].slice(0, 8);
  summary.nextStep = summary.review.length
    ? `Review ${summary.review[0]}, then try a fresh question without hints.`
    : 'Try a more challenging question on the same topic.';
  res.json(summary);
});

learningRoutes.get('/knowledge/:id/evidence', async (req, res) => {
  const user = accountFrom(res);
  const id = uuid.parse(req.params.id);
  const { rows: [knowledge] } = await pool.query(`SELECT ${knowledgeFields} FROM concepts WHERE id=$1 AND user_id=$2`, [id, user.id]);
  if (!knowledge) throw new HttpError(404, 'Concept not found.');
  const { rows: evidence } = await pool.query(
    `SELECT ${evidenceFields} FROM concept_evidence WHERE concept_id=$1 ORDER BY created_at DESC LIMIT 100`,
    [id],
  );
  res.json({ knowledge, evidence });
});

learningRoutes.patch('/knowledge/:id', async (req, res) => {
  const user = accountFrom(res);
  const id = uuid.parse(req.params.id);
  const { misconception } = z.object({ misconception: z.string().trim().max(380).nullable() }).parse(req.body);
  const { rows: [knowledge] } = await pool.query(
    `UPDATE concepts SET misconception=$3,updated_at=now() WHERE id=$1 AND user_id=$2 RETURNING ${knowledgeFields}`,
    [id, user.id, misconception || null],
  );
  if (!knowledge) throw new HttpError(404, 'Concept not found.');
  res.json(knowledge);
});

learningRoutes.delete('/knowledge/:id', async (req, res) => {
  await pool.query('DELETE FROM concepts WHERE id=$1 AND user_id=$2', [uuid.parse(req.params.id), accountFrom(res).id]);
  res.status(204).end();
});

learningRoutes.delete('/knowledge', async (_req, res) => {
  await pool.query('DELETE FROM concepts WHERE user_id=$1', [accountFrom(res).id]);
  res.status(204).end();
});
