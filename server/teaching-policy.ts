import { z } from 'zod';
export { requestsWalkthrough } from '../shared/study-intent.js';
import type { QuizOptions, QuizOutcome } from '../shared/quiz.js';

export const teachingPurposeSchema = z.enum(['diagnostic', 'practice', 'transfer', 'delayed']);
export type TeachingPurpose = z.infer<typeof teachingPurposeSchema>;

export const adaptiveCheckpointSchema = z.object({
  conceptId: z.uuid().optional(),
  purpose: teachingPurposeSchema,
  goal: z.string().max(380).optional(),
  verificationDueAt: z.iso.datetime().optional(),
});
export const adaptiveFeedbackSchema = z.object({
  misconception: z.string().max(380).optional(),
  missedCriterion: z.string().max(380).optional(),
});

const adaptiveAttemptLimit = 2;

export function adaptiveAttemptsFor(purpose: TeachingPurpose) {
  return purpose === 'delayed' ? 1 : adaptiveAttemptLimit;
}

export interface TeachingAction {
  kind: 'adaptive_lesson' | 'lesson' | 'walkthrough' | 'diagnose' | 'hint' | 'worked_example' | 'independent_practice' | 'transfer' | 'delayed' | 'progress';
  skill?: { id?: string; concept: string };
  goal?: string;
  priorConcept?: string;
  priorQuestion?: string;
  expectedAnswer?: string;
  previousQuestions?: string[];
  misconception?: string;
  missedCriterion?: string;
  verificationDueAt?: string;
}

export interface StudyPlanContext {
  title: string;
  currentStep?: { title: string; concept?: string; description: string };
  upcomingSteps: string[];
  completed: number;
  total: number;
}

export function isFocusedLessonRequest(content: string) {
  return /^(?:please\s+)?(?:teach|tutor)\s+me\s+(?:(?:how\s+)?to\s+)?(?:calculate|compute|evaluate|work out|solve (?:this|the following))\b/iu.test(content.trim());
}

interface CompletedCheckpoint {
  skill: NonNullable<TeachingAction['skill']>;
  purpose: TeachingPurpose;
  outcome: QuizOutcome;
  attempts: number;
  question: string;
  goal?: string;
  misconception?: string;
  missedCriterion?: string;
}

export function selectNextAction(checkpoint: CompletedCheckpoint): TeachingAction {
  const { skill, purpose, outcome, attempts, question, goal, misconception, missedCriterion } = checkpoint;
  const context = { skill, goal, priorQuestion: question, misconception, missedCriterion };
  switch (outcome) {
    case 'independent':
      return purpose === 'transfer' || purpose === 'delayed'
        ? { kind: 'progress', goal, priorConcept: skill.concept, priorQuestion: question }
        : { ...context, kind: 'transfer' };
    case 'supported':
    case 'skipped':
      return { ...context, kind: 'independent_practice' };
    case 'revealed':
      return { ...context, kind: 'worked_example' };
    case 'partial':
    case 'incorrect':
      return { ...context, kind: attempts >= adaptiveAttemptLimit ? 'worked_example' : 'hint' };
  }
}

export function purposeOf(kind: TeachingAction['kind']): TeachingPurpose {
  switch (kind) {
    case 'diagnose': return 'diagnostic';
    case 'transfer': return 'transfer';
    case 'delayed': return 'delayed';
    default: return 'practice';
  }
}

export function isAdaptivePractice(options: QuizOptions) {
  return options.difficulty === 'adaptive' && options.length === null;
}

export function startsAdaptiveQuiz(content: string) {
  const request = content.trim();
  if (/\b(?:beginner|intermediate|advanced|multiple.choice|fill.in.the.blank|written|numerical|flashcards?|\d+\s+questions?)\b/iu.test(request)) return false;
  return /^(?:please\s+)?(?:(?:quiz|test)\s+me\b|(?:ask|give)\s+me\s+(?:(?:a|one)\s+)?(?:practice\s+)?question\b)/iu.test(request);
}

export function startsGuidedStudy(content: string) {
  const request = content.trim().split(/\r?\n\s*\r?\n/u, 1)[0];
  if (/^(?:please\s+)?(?:teach|tutor)\s+me\b/iu.test(request)) return true;
  if (/\b(?:flashcards?|quiz me|test me|roadmap|study plan|worked (?:example|solution)|step.by.step solution|walk me through|show (?:me )?(?:the |your )?(?:calculation|derivation))\b|\.(?:pdf|txt|md|docx?|pptx?|epub)(?:[.?!\s]|$)/iu.test(request)) return false;
  if (/^(?:please\s+)?review\s+(?:my|this|the following)\s+(?:answer|solution|reasoning|code|draft|work)\b/iu.test(request)) return false;
  return /^(?:please\s+)?(?:(?:i (?:want|need|would like) to|help me|let me|let's)\s+)?(?:learn|study|master|prepare for|revise|review)\s+/iu.test(request);
}
