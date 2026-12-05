import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { credentialSourceSchema, modeSchema, providerIdSchema, type Activity, type Component, type ProviderSelection } from '../shared/protocol.js';
import { quizOptionsSchema, quizOutcomeSchema, quizRunSchema, type QuizRun } from '../shared/quiz.js';
import { continuesStudyPlan, requestsWalkthrough } from '../shared/study-intent.js';
import { rateLimit, type Account } from './auth.js';
import { artifactFields, messageFields, pool, sessionFields, storageTransaction } from './db.js';
import { accountFrom, HttpError, ownedSession, storageLimitError, uuid, type StudySession } from './http.js';
import { learningMemoryEnabled, publicArtifact, recordAssessment, resolveConcept, type Artifact } from './learning.js';
import { getProviderCatalog, getProviderModels, ProviderError, resolveProvider, type ModelMessage } from './providers.js';
import { requireSiwcContextApproval } from './siwc.js';
import { isPracticeControl, isSearchAvailable, runTutor } from './tutor.js';
import { completedQuizOutcome, quizMasteryScore, writtenQuizPassScore } from './quiz-policy.js';
import { learnerMessageLimit, learnerMessageTooLarge } from './tutor-context-budget.js';
import { assertInferenceAllowed } from './inference-access.js';
import { diagnostic } from './diagnostics.js';
import { savedProviderSchema } from './workspace.js';
import { beginTurn, cancelTurn, completeTurn, monitorTurn, readCompletedTurn, releaseTurn, turnStatus } from './turns.js';
import {
  adaptiveAttemptsFor, adaptiveCheckpointSchema, adaptiveFeedbackSchema, isAdaptivePractice, isFocusedLessonRequest, purposeOf,
  selectNextAction, startsAdaptiveQuiz, startsGuidedStudy, type StudyPlanContext, type TeachingAction,
} from './teaching-policy.js';

const apiKeySchema = z.string().trim().min(1).max(2048);
const quizScopeSchema = z.object({
  materialIds: z.array(uuid).max(10).default([]),
  sourceMode: z.enum(['materials', 'mixed']).default('mixed'),
});
const requestSchema = z.object({
  requestId: uuid.optional(),
  content: z.string().min(1).max(learnerMessageLimit).refine(content => content.trim().length > 0, 'Enter a message.'),
  mode: modeSchema.optional(),
  continueQuizId: uuid.optional(),
  answerQuizId: uuid.optional(),
  teachingReviewConceptId: uuid.optional(),
  quizOptions: quizOptionsSchema.optional(),
  provider: savedProviderSchema.extend({ apiKey: apiKeySchema.optional() }).optional(),
  chatgptConnectionId: uuid.optional(),
  search: z.boolean().default(false),
  searchQuery: z.string().max(400).optional(),
  consent: z.boolean().default(false),
  ...quizScopeSchema.shape,
}).refine(({ answerQuizId, continueQuizId }) => !answerQuizId || !continueQuizId, {
  path: ['answerQuizId'], message: 'Check the answer before requesting the next question.',
}).refine(({ answerQuizId, content }) => !answerQuizId || content.length <= 2000, {
  path: ['content'], message: 'Written answers must be 2,000 characters or fewer.',
}).refine(({ quizOptions, answerQuizId, continueQuizId }) => !quizOptions || (!answerQuizId && !continueQuizId), {
  path: ['quizOptions'], message: 'Choose quiz settings when starting a new quiz.',
}).refine(({ teachingReviewConceptId, answerQuizId, continueQuizId, quizOptions, mode }) =>
  !teachingReviewConceptId || (!answerQuizId && !continueQuizId && !quizOptions && (!mode || mode === 'adaptive')), {
  path: ['teachingReviewConceptId'], message: 'Start a retention check in Adaptive Study.',
});

function selectProvider(requested: ProviderSelection | undefined, user: Account) {
  const stored = savedProviderSchema.safeParse(user.settings.provider);
  const catalog = getProviderCatalog();
  const configured = catalog.find((provider) => provider.enabled && provider.defaultModel && provider.funding === 'local')
    ?? catalog.find((provider) => provider.enabled && provider.defaultModel);
  const selection = requested ?? (stored.success ? stored.data : undefined)
    ?? (configured ? { id: configured.id, model: configured.defaultModel, credentialSource: 'instance' as const } : undefined);
  if (!selection) throw new HttpError(422, 'Connect an AI provider in Settings to start a study session.');
  return selection;
}

type ContextMessage = ModelMessage & { activity?: Activity; hasFlashcards?: boolean };

async function getQuizContinuation(session: StudySession, userId: string, artifactId: string) {
  const { rows: [current] } = await pool.query<{ component: Extract<Component, { type: 'quiz' }>; state: Record<string, unknown> }>(`
    SELECT component,state FROM artifacts
    WHERE id=$3 AND session_id=$1 AND user_id=$2 AND component->>'type'='quiz'`, [session.id, userId, artifactId]);
  if (!current) throw new HttpError(404, 'Quiz question not found in this session.');
  if (current.state.done !== true) throw new HttpError(409, 'Finish this question before continuing.');
  if (typeof current.state.nextQuizId === 'string') throw new HttpError(409, 'This quiz already has a next question. Open it to continue.');
  const run = quizRunSchema.safeParse(current.state.quizRun).data;
  if (run && run.options.length !== null && run.number >= run.options.length) {
    throw new HttpError(409, 'You have finished this quiz. Open the results to review your answers.');
  }
  const { rows } = await pool.query<{ question: string }>(`
    SELECT component->>'question' AS question FROM artifacts
    WHERE session_id=$1 AND user_id=$2 AND component->>'type'='quiz'
      AND ($4::text IS NULL OR state->'quizRun'->>'id'=$4)
    ORDER BY (id=$3) DESC, updated_at DESC LIMIT $5`,
    [session.id, userId, artifactId, run?.id ?? null, run ? 20 : 8],
  );
  const adaptive = adaptiveCheckpointSchema.safeParse(current.state.adaptive).data;
  const outcome = quizOutcomeSchema.safeParse(current.state.quizOutcome).data;
  const feedback = adaptiveFeedbackSchema.safeParse(current.state.adaptiveFeedback).data;
  return {
    topic: (run && typeof current.state.quizTopic === 'string' ? current.state.quizTopic : undefined) ?? current.component.concept ?? current.component.title,
    multipleChoice: current.component.options.length > 0,
    previousQuestions: rows.map(item => item.question),
    run,
    scope: quizScopeSchema.safeParse(current.state.quizScope).data,
    teachingAction: adaptive && outcome ? selectNextAction({
      skill: { id: adaptive.conceptId, concept: current.component.concept ?? current.component.title },
      purpose: adaptive.purpose,
      attempts: typeof current.state.attempts === 'number' ? current.state.attempts : 0,
      outcome,
      question: current.component.question,
      goal: adaptive.goal,
      ...feedback,
    }) : undefined,
  };
}

async function getWrittenQuestion(session: StudySession, userId: string, artifactId: string) {
  const { rows: [artifact] } = await pool.query<Artifact>(`
    SELECT ${artifactFields} FROM artifacts
    WHERE id=$1 AND session_id=$2 AND user_id=$3 AND component->>'type'='quiz'`, [artifactId, session.id, userId]);
  if (!artifact || artifact.component.type !== 'quiz') throw new HttpError(404, 'Quiz question not found in this session.');
  const question = artifact.component;
  if (question.options.length) throw new HttpError(422, 'Choose an option for this question.');
  if (artifact.state.done === true) throw new HttpError(409, 'This question already has feedback.');
  const run = quizRunSchema.safeParse(artifact.state.quizRun).data;
  const adaptive = adaptiveCheckpointSchema.safeParse(artifact.state.adaptive).data;
  const attempts = typeof artifact.state.attempts === 'number' ? artifact.state.attempts : 0;
  const maxAttempts = adaptive ? adaptiveAttemptsFor(adaptive.purpose) : run ? 3 : 1;
  return {
    id: artifact.id, question: question.question, concept: question.concept ?? question.title,
    expectedAnswer: question.explanation, correctIndex: question.correctIndex, run, scope: quizScopeSchema.safeParse(artifact.state.quizScope).data,
    adaptive, maxAttempts, allowRetry: attempts + 1 < maxAttempts,
  };
}

async function getTeachingReview(user: Account, session: StudySession, conceptId: string) {
  if (session.temporary || user.settings.memoryEnabled === false) {
    throw new HttpError(422, 'Retention checks use learning memory. Open a saved study session with memory enabled.');
  }
  const { rows: [skill] } = await pool.query<{ id: string; concept: string; verificationDueAt: Date; due: boolean }>(`
    SELECT id,concept,verification_due_at AS "verificationDueAt",COALESCE(verification_due_at<=now(),false) AS due
    FROM concepts WHERE id=$1 AND user_id=$2 AND project_id IS NOT DISTINCT FROM $3`,
  [conceptId, user.id, session.projectId]);
  if (!skill) throw new HttpError(404, 'This skill is not available in the current project.');
  if (!skill.due) throw new HttpError(409, 'This skill is not due for a retention check.');
  const { rows } = await pool.query<{ question: string; scope: unknown }>(`
    SELECT a.component->>'question' AS question,a.state->'quizScope' AS scope
    FROM artifacts a JOIN study_sessions s ON s.id=a.session_id AND s.user_id=a.user_id
    WHERE a.user_id=$1 AND s.project_id IS NOT DISTINCT FROM $2 AND NOT s.temporary
      AND a.component->>'type'='quiz' AND a.state->'adaptive'->>'conceptId'=$3
    ORDER BY a.updated_at DESC LIMIT 8`, [user.id, session.projectId, conceptId]);
  const action: TeachingAction = {
    kind: 'delayed', skill: { id: skill.id, concept: skill.concept },
    verificationDueAt: skill.verificationDueAt.toISOString(), previousQuestions: rows.map(row => row.question),
  };
  return { action, scope: quizScopeSchema.safeParse(rows[0]?.scope).data };
}

async function getHistory(userId: string, session: StudySession): Promise<ContextMessage[]> {
  const { rows } = await pool.query<ContextMessage>(
    `SELECT m.role,m.content,m.activity,EXISTS (
      SELECT 1 FROM artifacts a WHERE a.session_id=m.session_id AND a.user_id=m.user_id
        AND a.message_id=m.id AND a.component->>'type'='flashcards'
    ) AS "hasFlashcards"
    FROM messages m WHERE m.session_id=$1 AND m.user_id=$2 ORDER BY m.created_at DESC,m.id DESC LIMIT 20`,
    [session.id, userId],
  );
  let remaining = 42_000;
  const result: ContextMessage[] = [];
  for (const row of rows) {
    if (remaining <= 0) break;
    const content = row.content.slice(0, Math.min(remaining, 8000));
    result.unshift({ ...row, content });
    remaining -= content.length;
  }
  return result;
}

async function getActivityContext(userId: string, session: StudySession) {
  const [artifactData, linkedData] = await Promise.all([
    pool.query<{ component: { type?: string; title?: string; concept?: string }; state: Record<string, unknown> }>(
      'SELECT component,state FROM artifacts WHERE user_id=$1 AND session_id=$2 ORDER BY updated_at DESC LIMIT 12',
      [userId, session.id],
    ),
    session.parentSessionId && !session.branchSnapshot
      ? pool.query<ModelMessage>(
        'SELECT role,content FROM messages WHERE session_id=$1 AND user_id=$2 ORDER BY created_at DESC LIMIT 4',
        [session.parentSessionId, userId],
      )
      : undefined,
  ]);
  const reviews = artifactData.rows.map(({ component, state }) => ({
    type: component.type,
    title: component.title,
    concept: component.concept,
    completed: state.completed,
    quizSolved: state.done,
    quizCorrect: state.correct,
    attempts: state.attempts,
    hintsUsed: state.hintCount,
    reviewedCards: state.schedule && typeof state.schedule === 'object' ? Object.keys(state.schedule).length : undefined,
    testedParameters: state.parameters,
  }));
  const linked = linkedData?.rows.toReversed().map(({ role, content }) => ({ role, content: content.slice(0, 950) })) ?? [];
  return JSON.stringify({ activities: reviews, linkedMessages: linked }).slice(0, 7500);
}

async function getKnowledge(user: Account, projectId: string | null, content: string, temporary: boolean) {
  if (temporary || user.settings.memoryEnabled === false) return [];
  const { rows } = await pool.query<{ concept: string; mastery: number; misconception: string | null; dueAt: Date; attempts: number }>(`
    SELECT concept,mastery,misconception,due_at AS "dueAt",evidence_count AS attempts FROM concepts
    WHERE user_id=$1 AND evidence_count > 0 AND (project_id IS NOT DISTINCT FROM $2 OR
      (project_id IS NULL AND strpos(lower($3),left(lower(concept),50))>0))
    ORDER BY (strpos(lower($3),left(lower(concept),50))>0) DESC,
      (misconception IS NOT NULL) DESC,(due_at<=now()) DESC,updated_at DESC LIMIT 14`,
    [user.id, projectId, content],
  );
  return rows;
}

async function getStudyPlan(userId: string, sessionId: string): Promise<StudyPlanContext | undefined> {
  const { rows: [plan] } = await pool.query<{
    component: Extract<Component, { type: 'roadmap' }>;
    state: Artifact['state'];
  }>(`
    SELECT component,state FROM artifacts
    WHERE user_id=$1 AND session_id=$2 AND component->>'type'='roadmap' AND state @> '{"adaptivePlan":true}'::jsonb
    ORDER BY updated_at DESC,id DESC LIMIT 1`, [userId, sessionId]);
  if (!plan) return;
  const { title, steps } = plan.component;
  const completed = Array.isArray(plan.state.completed) ? plan.state.completed : [];
  const [step, ...remaining] = steps.filter((_, index) => !completed.includes(index));
  return {
    title,
    currentStep: step && { title: step.title, concept: step.concept, description: step.description.slice(0, 400) },
    upcomingSteps: remaining.slice(0, 4).map(item => item.title),
    completed: steps.length - remaining.length - (step ? 1 : 0),
    total: steps.length,
  };
}

async function getOpenAdaptiveCheck(userId: string, sessionId: string) {
  const { rows: [check] } = await pool.query<{
    id: string; component: Extract<Component, { type: 'quiz' }>; state: Artifact['state'];
  }>(`
    SELECT a.id,a.component,a.state
    FROM artifacts a JOIN messages m ON m.id=a.message_id
    WHERE a.user_id=$1 AND a.session_id=$2 AND a.component->>'type'='quiz' AND a.state ? 'adaptive'
    ORDER BY m.created_at DESC,m.id DESC LIMIT 1`, [userId, sessionId]);
  if (!check || check.state.done === true) return;
  const { question, title, concept, explanation, correctIndex, options } = check.component;
  const correctOption = correctIndex === undefined ? undefined : options[correctIndex];
  return {
    id: check.id, question, concept: concept ?? title, correctIndex,
    expectedAnswer: [correctOption, explanation].filter(Boolean).join('\n') || undefined,
    scope: quizScopeSchema.safeParse(check.state.quizScope).data,
  };
}

async function getMaterials(userId: string, session: StudySession, ids: string[], scope: 'context' | 'selected' | 'saved') {
  const uniqueIds = [...new Set(ids)];
  const { rows } = await pool.query<{ id: string; name: string; content: string }>(`
    SELECT id,name,content FROM materials WHERE user_id=$1 AND
      (id=ANY($2::uuid[]) OR (NOT $6::boolean AND (session_id=$3 OR
        ($4::uuid IS NOT NULL AND project_id=$4 AND session_id IS NULL) OR
        ($5::uuid IS NOT NULL AND session_id=$5))))
    ORDER BY (id=ANY($2::uuid[])) DESC, created_at DESC LIMIT 10`,
    [userId, uniqueIds, session.id, session.projectId, session.parentSessionId, scope !== 'context'],
  );
  if (scope !== 'saved' && uniqueIds.some((id) => !rows.some((item) => item.id === id))) {
    throw new HttpError(404, 'One or more selected study materials could not be found.');
  }
  return rows;
}

function sameTurnHash({ requestId: _id, consent: _consent, provider, ...body }: z.infer<typeof requestSchema>) {
  const selection = provider && {
    id: provider.id, model: provider.model, reasoningEffort: provider.reasoningEffort, credentialSource: provider.credentialSource,
  };
  return createHash('sha256').update(JSON.stringify({ ...body, provider: selection })).digest('hex');
}

export const conversationRoutes = Router();

conversationRoutes.post('/providers/:id/models',
  rateLimit(20, 60_000, (_req, res) => accountFrom(res).id),
  async (req, res) => {
    const id = providerIdSchema.parse(req.params.id);
    const { apiKey, credentialSource } = z.object({
      apiKey: apiKeySchema.optional(), credentialSource: credentialSourceSchema.optional(),
    }).parse(req.body);
    res.json({ models: await getProviderModels(id, apiKey, undefined, accountFrom(res).id, credentialSource) });
  },
);

conversationRoutes.get('/sessions/:id/turns/:requestId', async (req, res) => {
  const user = accountFrom(res);
  res.json(await turnStatus(uuid.parse(req.params.id), user.id, uuid.parse(req.params.requestId)));
});

conversationRoutes.delete('/sessions/:id/turns/:requestId',
  rateLimit(30, 60_000, (_req, res) => accountFrom(res).id),
  async (req, res) => {
    const user = accountFrom(res);
    await cancelTurn(uuid.parse(req.params.id), user.id, uuid.parse(req.params.requestId));
    res.status(204).end();
  },
);

const streamHeaders = {
  'Content-Type': 'application/x-ndjson; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
};

conversationRoutes.post('/sessions/:id/messages',
  rateLimit(30, 60_000, (_req, res) => accountFrom(res).id),
  async (req, res) => {
    const user = accountFrom(res);
    const sessionId = uuid.parse(req.params.id);
    if (typeof req.body?.content === 'string' && req.body.content.length > learnerMessageLimit) {
      throw learnerMessageTooLarge({ maxCharacters: learnerMessageLimit });
    }
    const payload = requestSchema.parse(req.body);
    const request = payload.requestId ? { id: payload.requestId, hash: sameTurnHash(payload) } : undefined;
    const token = randomUUID();
    const replay = await beginTurn(sessionId, user.id, token, request);
    if (replay) {
      const completed = await readCompletedTurn(sessionId, user.id, replay);
      res.set(streamHeaders).end(JSON.stringify(completed) + '\n');
      return;
    }

    const controller = new AbortController();
    const stop = () => controller.abort();
    const disposeMonitor = request ? monitorTurn(sessionId, request.id, token, controller) : undefined;
    if (!request) res.on('close', stop);
    let streaming = false;
    try {
      const session = await ownedSession(sessionId, user.id);
      const selection = selectProvider(payload.provider, user);
      const resolved = resolveProvider(selection, user.id);
      try {
        await assertInferenceAllowed(resolved);
      } catch (error) {
        if (error instanceof HttpError) diagnostic('tutor_turn', {
          correlationId: request?.id ?? token, provider: resolved.id, model: resolved.model,
          errorCode: error.code, validation: 'not_run', contextBudget: 'not_run',
        });
        throw error;
      }
      const chatgptConnectionId = resolved.id === 'chatgpt'
        ? await requireSiwcContextApproval(user.id, payload.chatgptConnectionId)
        : undefined;
      if (resolved.id !== 'chatgpt' && resolved.funding !== 'local' && !payload.consent) {
        throw new HttpError(403, 'Confirm permission to send the prompt and relevant study context to the selected service.');
      }
      if (payload.search && !isSearchAvailable()) throw new HttpError(422, 'Web research is unavailable on this instance.');
      if (session.archived) throw new HttpError(409, 'Restore this archived session to continue studying.');

      const quiz = payload.continueQuizId ? await getQuizContinuation(session, user.id, payload.continueQuizId) : undefined;
      const submitted = payload.answerQuizId ? await getWrittenQuestion(session, user.id, payload.answerQuizId) : undefined;
      const mode = quiz || submitted ? 'quiz' : payload.mode ?? session.mode;
      if (payload.quizOptions && mode !== 'quiz') throw new HttpError(422, 'Quiz settings are available only in Quiz mode.');
      if (payload.teachingReviewConceptId && mode !== 'adaptive') {
        throw new HttpError(422, 'Retention checks are available in Adaptive Study.');
      }
      const teachingReview = payload.teachingReviewConceptId
        ? await getTeachingReview(user, session, payload.teachingReviewConceptId) : undefined;
      const guidedMode = mode === 'adaptive' || mode === 'personal';
      const walkthrough = !quiz && !teachingReview && !payload.quizOptions
        && (guidedMode || !!submitted?.adaptive) && requestsWalkthrough(payload.content);
      const practiceControl = mode === 'adaptive' && !teachingReview && isPracticeControl(payload.content);
      const openCheck = mode === 'adaptive' && (walkthrough || practiceControl)
        ? await getOpenAdaptiveCheck(user.id, session.id) : undefined;
      const walkthroughCheck = walkthrough ? submitted ?? openCheck : undefined;
      const written = walkthrough ? undefined : submitted;
      const savedReviewScope = !payload.materialIds.length && !payload.search
        && (payload.sourceMode === 'mixed' || teachingReview?.scope?.sourceMode === 'materials')
        ? teachingReview?.scope : undefined;
      const questionScope = quiz?.scope ?? submitted?.scope ?? walkthroughCheck?.scope;
      const sourceMode = questionScope?.sourceMode
        ?? (!payload.search && teachingReview?.scope?.sourceMode === 'materials' ? 'materials' : payload.sourceMode);
      const materialIds = questionScope?.materialIds ?? savedReviewScope?.materialIds ?? payload.materialIds;
      const savedSourcesOnly = sourceMode === 'materials' && materialIds.length > 0
        && Boolean(quiz?.teachingAction || walkthroughCheck || savedReviewScope);
      const materialScope = savedSourcesOnly ? 'saved' : teachingReview && sourceMode === 'materials' && payload.materialIds.length ? 'selected' : 'context';
      if (payload.search && sourceMode === 'materials' && !questionScope && !written) {
        throw new HttpError(422, 'Choose mixed sources before enabling web research.');
      }
      const [history, knowledge, materials, activityContext, studyPlan] = await Promise.all([
        written ? [] : getHistory(user.id, session),
        written ? [] : getKnowledge(user, session.projectId, quiz?.topic ?? payload.content, session.temporary),
        written ? [] : getMaterials(user.id, session, materialIds, materialScope),
        written ? undefined : getActivityContext(user.id, session),
        written ? undefined : getStudyPlan(user.id, session.id),
      ]);
      if (!written && sourceMode === 'materials' && materials.length === 0) {
        throw new HttpError(422, savedSourcesOnly
          ? 'The original study materials are unavailable. Attach replacement notes to start a new check.'
          : 'Attach a study material before using materials-only mode.');
      }
      if (controller.signal.aborted || (!request && res.destroyed)) return;

      const quizRun: QuizRun | undefined = quiz?.run
        ? { ...quiz.run, number: quiz.run.number + 1 }
        : payload.quizOptions ? { id: randomUUID(), number: 1, options: payload.quizOptions } : undefined;
      let teachingAction: TeachingAction | undefined = teachingReview?.action ?? quiz?.teachingAction;
      if (walkthrough) {
        teachingAction = {
          kind: 'walkthrough',
          skill: walkthroughCheck && { concept: walkthroughCheck.concept },
          priorQuestion: walkthroughCheck?.question,
          expectedAnswer: walkthroughCheck?.expectedAnswer,
        };
      } else if (!teachingAction && !quiz && !written) {
        const continuation = continuesStudyPlan(payload.content);
        const existingGoal = continuation && mode === 'adaptive' && !studyPlan
          ? history.find(message => message.role === 'user' && startsGuidedStudy(message.content)
            && !isFocusedLessonRequest(message.content))?.content : undefined;
        const goal = (existingGoal ?? payload.content).trim().split(/\r?\n/u, 1)[0].slice(0, 380);
        if (guidedMode && (startsGuidedStudy(payload.content) || continuation && (studyPlan || existingGoal))) {
          const startPlan = mode === 'adaptive' && !studyPlan && !isFocusedLessonRequest(goal);
          teachingAction = { kind: startPlan ? 'adaptive_lesson' : 'lesson', goal };
        } else if (mode === 'adaptive' && startsAdaptiveQuiz(payload.content)
          || mode === 'quiz' && (payload.quizOptions ? isAdaptivePractice(payload.quizOptions) : startsAdaptiveQuiz(payload.content))) {
          teachingAction = { kind: 'diagnose', goal };
        }
      }
      const emit = (event: object) => {
        if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n');
      };
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const startStream = () => {
        streaming = true;
        if (!res.destroyed) {
          res.set(streamHeaders);
          res.flushHeaders();
        }
        heartbeat = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write('\n');
        }, 12_000);
        heartbeat.unref();
      };
      try {
        const reply = await runTutor({
          mode: practiceControl && openCheck ? 'quiz' : mode,
          continueQuiz: quiz,
          quizOptions: quizRun?.options,
          teachingAction,
          studyPlan,
          answerQuiz: written ? {
            question: written.question, concept: written.concept, expectedAnswer: written.expectedAnswer, answer: payload.content,
            questionType: written.run?.options.questionType, allowRetry: written.allowRetry,
            ...(written.adaptive ? { adaptive: true } : {}),
          } : undefined,
          activityContext,
          sourceMode: written ? undefined : sourceMode,
          messages: [...history, { role: 'user', content: payload.content }],
          provider: selection,
          providerAccountId: user.id,
          chatgptConnectionId,
          knowledge,
          materials,
          search: !written && sourceMode !== 'materials' && payload.search,
          searchQuery: payload.searchQuery,
          preferences: {
            teachingStyle: typeof user.settings.teachingStyle === 'string' ? user.settings.teachingStyle : undefined,
            pace: typeof user.settings.pace === 'string' ? user.settings.pace : undefined,
            difficulty: typeof user.settings.difficulty === 'string' ? user.settings.difficulty : undefined,
            explanationDepth: typeof user.settings.explanationDepth === 'string' ? user.settings.explanationDepth : undefined,
          },
        }, (text) => emit({ type: 'delta', text }), controller.signal, {
          onReady: startStream, correlationId: request?.id ?? token,
          onReasoningSummary: text => emit({ type: 'reasoning_summary', text }),
        });
        if (controller.signal.aborted) return;

        const result = await storageTransaction(async (db) => {
          const { rows: [active] } = await db.query<{ project_id: string | null; temporary: boolean }>(
            'SELECT project_id,temporary FROM study_sessions WHERE id=$1 AND user_id=$2 FOR UPDATE', [session.id, user.id],
          );
          if (!active) throw new HttpError(404, 'This study session was deleted.');
          if (teachingReview && active.project_id !== session.projectId) {
            throw new HttpError(409, 'This session changed projects. Start the retention check from Knowledge progress again.');
          }
          if (controller.signal.aborted) throw controller.signal.reason;
          let answeredQuiz: Artifact | undefined;
          const mayRecordProgress = !!written || !!teachingAction && reply.components.some(component => component.type === 'quiz');
          const useMemory = mayRecordProgress && !active.temporary && user.settings.memoryEnabled !== false
            && await learningMemoryEnabled(db, user.id);
          if (teachingReview && mayRecordProgress && !useMemory) {
            throw new HttpError(409, 'Learning memory is off. Enable it to start a retention check.');
          }
          if (written) {
            if (!reply.assessment) throw new ProviderError('The model did not grade this answer. Try checking it again.');
            const { rows: [current] } = await db.query<{ state: Artifact['state'] }>(`
              SELECT state FROM artifacts WHERE id=$1 AND session_id=$2 AND user_id=$3 FOR UPDATE`, [written.id, session.id, user.id]);
            if (!current || current.state.done === true) throw new HttpError(409, 'This question already has feedback.');
            const attempts = typeof current.state.attempts === 'number' ? current.state.attempts + 1 : 1;
            const hintCount = typeof current.state.hintCount === 'number' ? current.state.hintCount : 0;
            const correct = reply.assessment.score >= writtenQuizPassScore;
            const done = correct || attempts >= written.maxAttempts;
            const usedSupport = hintCount > 0 || attempts > 1;
            const outcome = completedQuizOutcome(reply.assessment.score, usedSupport);
            const state = {
              done,
              correct,
              attempts,
              feedback: reply.text.slice(0, 2500),
              writtenAnswer: payload.content,
              draft: payload.content,
              ...((written.run || written.adaptive) && done ? { quizOutcome: outcome } : {}),
              ...(written.adaptive ? { adaptiveFeedback: !correct ? {
                misconception: reply.assessment.misconception,
                missedCriterion: reply.assessment.missedCriterion,
              } : null } : {}),
            };
            const { rows: [saved] } = await db.query<Artifact>(`
              UPDATE artifacts SET state=state || $4::jsonb, updated_at=now()
              WHERE id=$1 AND session_id=$2 AND user_id=$3 AND NOT (state @> '{"done":true}'::jsonb)
              RETURNING ${artifactFields}`, [written.id, session.id, user.id, JSON.stringify(state)]);
            if (!saved) throw new HttpError(409, 'This question already has feedback.');
            answeredQuiz = publicArtifact(saved);
            if (done && useMemory) {
              await recordAssessment(db, user.id, active.project_id, 'quiz', written.id, {
                ...reply.assessment, score: quizMasteryScore(reply.assessment.score, usedSupport),
              }, {
                ...written.adaptive, purpose: written.adaptive?.purpose ?? 'practice',
                outcome, hintCount, attempts, question: written.question,
              });
            }
          }
          if (walkthroughCheck) {
            const state = {
              done: true,
              correct: false,
              correctIndex: walkthroughCheck.correctIndex,
              quizOutcome: 'revealed',
              feedback: 'See the step-by-step explanation in the conversation.',
            };
            const { rows: [saved] } = await db.query<Artifact>(`
              UPDATE artifacts SET state=state || $4::jsonb, updated_at=now()
              WHERE id=$1 AND session_id=$2 AND user_id=$3 AND NOT (state @> '{"done":true}'::jsonb)
              RETURNING ${artifactFields}`, [walkthroughCheck.id, session.id, user.id, JSON.stringify(state)]);
            if (saved) answeredQuiz = publicArtifact(saved);
          }
          const { rows: [userMessage] } = await db.query(
            `INSERT INTO messages(session_id,user_id,role,content) VALUES($1,$2,'user',$3) RETURNING ${messageFields}`,
            [session.id, user.id, payload.content],
          );
          const { rows: [assistantMessage] } = await db.query(
            `INSERT INTO messages(session_id,user_id,role,content,activity,provider,model,prompt_version,interaction_intent)
              VALUES($1,$2,'assistant',$3,$4,$5,$6,$7,$8) RETURNING ${messageFields}`,
            [session.id, user.id, reply.text, reply.activity, resolved.id, resolved.model, reply.promptVersion, reply.intent],
          );
          const artifacts: Artifact[] = [];
          let continuedQuiz: Artifact | undefined;
          for (const component of reply.components) {
            let artifactState: Artifact['state'] = {};
            if (component.type === 'roadmap' && teachingAction?.kind === 'adaptive_lesson') {
              artifactState = { adaptivePlan: true };
            }
            if (component.type === 'quiz') {
              const adaptive = teachingAction && {
                purpose: purposeOf(teachingAction.kind),
                conceptId: useMemory ? await resolveConcept(db, user.id, active.project_id,
                  teachingAction.skill?.concept ?? component.concept ?? component.title, teachingAction.skill?.id) : undefined,
                goal: teachingAction.goal,
                verificationDueAt: teachingAction.verificationDueAt,
              };
              artifactState = {
                quizScope: { sourceMode, materialIds: adaptive && sourceMode === 'materials' ? materials.map(item => item.id) : materialIds },
                ...(quizRun ? { quizRun, quizTopic: quiz?.topic ?? component.title } : {}),
                ...(adaptive ? { adaptive } : {}),
              };
            }
            const { rows: [artifact] } = await db.query<Artifact>(
              `INSERT INTO artifacts(message_id,session_id,user_id,component,state) VALUES($1,$2,$3,$4,$5) RETURNING ${artifactFields}`,
              [assistantMessage.id, session.id, user.id, component, artifactState],
            );
            if (component.type === 'quiz' && payload.continueQuizId) {
              const { rows: [linked] } = await db.query<Artifact>(`UPDATE artifacts SET state=state || jsonb_build_object('nextQuizId',$4::text)
                WHERE id=$1 AND session_id=$2 AND user_id=$3 AND NOT (state ? 'nextQuizId') RETURNING ${artifactFields}`,
              [payload.continueQuizId, session.id, user.id, artifact.id]);
              if (!linked) throw new HttpError(409, 'This quiz already has a next question. Open it to continue.');
              continuedQuiz = publicArtifact(linked);
            }
            artifacts.push(publicArtifact(artifact));
          }
          const title = payload.content.replace(/\s+/g, ' ').slice(0, 64);
          const { rows: [updated] } = await db.query<StudySession>(
            `UPDATE study_sessions SET title=CASE WHEN title='Untitled session' THEN $3 ELSE title END,
              mode=CASE WHEN mode=$4 THEN $5 ELSE mode END,updated_at=now()
              WHERE id=$1 AND user_id=$2 RETURNING ${sessionFields}`, [session.id, user.id, title, session.mode, quiz || submitted ? session.mode : mode],
          );
          await completeTurn(db, session.id, token, request, {
            userMessageId: userMessage.id, assistantMessageId: assistantMessage.id, artifactIds: artifacts.map(artifact => artifact.id),
            answeredQuizId: answeredQuiz?.id, continuedQuizId: continuedQuiz?.id, notice: reply.notice,
          });
          return { userMessage, assistantMessage, artifacts, session: updated, answeredQuiz, continuedQuiz };
        });
        emit({ type: 'done', ...result, notice: reply.notice });
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (!streaming) throw cause;
        const error = storageLimitError(cause) ?? cause;
        const known = error instanceof HttpError || error instanceof ProviderError;
        const code = error instanceof HttpError ? error.code : error instanceof ProviderError ? error.category : undefined;
        if (!known && !(error instanceof Error && error.name === 'TimeoutError')) {
          console.error('Tutor request failed', error instanceof Error ? error.name : 'UnknownError');
        }
        emit({
          type: 'error', code, details: error instanceof HttpError ? error.details : undefined,
          error: known ? error.message : error instanceof Error && error.name === 'TimeoutError'
            ? 'The model took too long to respond. Try again or choose a faster model.'
            : 'The tutor request could not be completed. Please try again.',
        });
      } finally {
        clearInterval(heartbeat);
      }
    } finally {
      disposeMonitor?.();
      res.off('close', stop);
      await releaseTurn(sessionId, token).catch(() => undefined);
      if (!res.writableEnded && !res.destroyed && (streaming || controller.signal.aborted)) res.end();
    }
  },
);
