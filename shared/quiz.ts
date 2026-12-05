import { z } from 'zod';

export const quizOptionsSchema = z.object({
  difficulty: z.enum(['adaptive', 'beginner', 'intermediate', 'advanced']),
  questionType: z.enum(['adaptive', 'multiple-choice', 'written', 'fill-in-the-blank', 'numerical', 'scenario']),
  length: z.number().int().min(3).max(20).nullable(),
});

export const quizRunSchema = z.object({
  id: z.uuid(),
  number: z.number().int().positive(),
  options: quizOptionsSchema,
});

export const quizOutcomeSchema = z.enum(['independent', 'supported', 'partial', 'incorrect', 'revealed', 'skipped']);

export type QuizOptions = z.infer<typeof quizOptionsSchema>;
export type QuizRun = z.infer<typeof quizRunSchema>;
export type QuizOutcome = z.infer<typeof quizOutcomeSchema>;

export type QuizSummary = {
  total: number;
  independent: number;
  supported: number;
  partial: number;
  incorrect: number;
  revealed: number;
  skipped: number;
  strengths: string[];
  review: string[];
  nextStep: string;
};

export const defaultQuizOptions: QuizOptions = { difficulty: 'adaptive', questionType: 'adaptive', length: null };
