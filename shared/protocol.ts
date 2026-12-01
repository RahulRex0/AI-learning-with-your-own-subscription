import { z } from 'zod';

export const modes = ['adaptive', 'personal', 'flashcards', 'plan', 'quiz'] as const;
export const modeSchema = z.enum(modes);
export type Mode = z.infer<typeof modeSchema>;

export const providerIds = [
  'openai', 'anthropic', 'gemini', 'deepseek', 'openrouter', 'ollama', 'lmstudio', 'compatible', 'chatgpt',
] as const;
export const providerIdSchema = z.enum(providerIds);
export type ProviderId = z.infer<typeof providerIdSchema>;

export const standardReasoningEfforts = ['low', 'medium', 'high'] as const;
export const reasoningEfforts = ['none', 'minimal', ...standardReasoningEfforts, 'xhigh', 'max', 'ultra'] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];
export type Funding = 'user-key' | 'server-key' | 'local' | 'server-endpoint' | 'chatgpt-plan';

export interface ProviderSelection {
  id: ProviderId;
  model: string;
  reasoningEffort?: ReasoningEffort;
  apiKey?: string;
}

export interface ProviderCapabilities {
  text: true;
  streaming: true;
  structuredOutputs: 'validated';
  reasoningEffort: boolean;
  reasoningEfforts?: ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
  webSearch: false;
  imageUnderstanding: false;
  nativeFiles: false;
  toolCalling: false;
  multimodal: false;
  contextWindowTokens?: number;
  studyContextCharacters: number;
}

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  models: string[];
  modelNames?: Record<string, string>;
  defaultModel: string;
  enabled: boolean;
  requiresKey: boolean;
  acceptsUserKey: boolean;
  funding: Funding;
  chatgptApproval?: { connectionId: string; granted: boolean };
  capabilities: ProviderCapabilities;
  modelCapabilities: Record<string, ProviderCapabilities>;
}

export const activities = [
  'assessing', 'planning', 'learning', 'practicing', 'reviewing', 'correcting', 'retesting', 'progressing', 'researching',
] as const;
export const activitySchema = z.enum(activities);
export type Activity = z.infer<typeof activitySchema>;

const title = z.string().trim().min(1).max(140);
const brief = z.string().trim().min(1).max(380);
const detail = z.string().trim().min(1).max(1800);
const url = z.string().max(1600).refine((value) => {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}, 'Use a valid HTTP or HTTPS URL.');

export const sourceSchema = z.object({ title, url, description: detail.optional() });
export type Source = z.infer<typeof sourceSchema>;

export const flashcardSchema = z.object({ front: detail, back: detail, concept: title.optional() });
export type Flashcard = z.infer<typeof flashcardSchema>;

export const roadmapStepSchema = z.object({
  title,
  description: detail,
  concept: title.optional(),
  prerequisites: z.array(title).max(8).optional(),
  minutes: z.number().int().min(1).max(10080).optional(),
});

const flashcards = z.object({
  type: z.literal('flashcards'),
  title,
  cards: z.array(flashcardSchema).min(1).max(24),
});
const roadmap = z.object({
  type: z.literal('roadmap'),
  title,
  steps: z.array(roadmapStepSchema).min(1).max(24),
});
const quiz = z.object({
  type: z.literal('quiz'),
  title,
  question: detail,
  options: z.array(brief).max(6),
  correctIndex: z.number().int().min(0).max(5).optional(),
  hint: detail.optional(),
  hints: z.array(detail).max(3).optional(),
  explanation: detail.optional(),
  concept: title.optional(),
});
const simulation = z.object({
  type: z.literal('simulation'),
  title,
  kind: z.enum(['velocity', 'cardiac-output', 'projectile']),
  description: detail.optional(),
});
const graph = z.object({
  type: z.literal('graph'),
  title,
  xLabel: title,
  yLabel: title,
  points: z.array(z.object({ x: z.number().min(-1e12).max(1e12), y: z.number().min(-1e12).max(1e12) })).min(2).max(100),
  description: detail.optional(),
});
const conceptMap = z.object({
  type: z.literal('concept-map'),
  title,
  nodes: z.array(z.object({ id: title, title, description: detail.optional() })).min(1).max(24),
  edges: z.array(z.object({ from: title, to: title })).max(48),
});
const sources = z.object({ type: z.literal('sources'), title, sources: z.array(sourceSchema).min(1).max(8) });

export const componentSchema = z.discriminatedUnion('type', [
  flashcards, roadmap, quiz, simulation, graph, conceptMap, sources,
]);
export type Component = z.infer<typeof componentSchema>;

export const assessmentSchema = z.object({
  concept: title,
  score: z.number().min(0).max(100),
  misconception: brief.optional(),
});
export type Assessment = z.infer<typeof assessmentSchema>;

export interface TutorReply {
  text: string;
  activity: Activity;
  components: Component[];
  assessment?: Assessment;
  notice?: string;
}
