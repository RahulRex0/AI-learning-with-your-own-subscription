import { z } from 'zod';
import { flashcardSchema, roadmapStepSchema } from './protocol';

export const artifactContentRevision = z.number().int().min(0);
const originalIndex = z.number().int().min(0).max(23).optional();
const editFields = {
  title: z.string().trim().min(1).max(140),
  revision: artifactContentRevision,
};

export const artifactEditSchema = z.discriminatedUnion('type', [
  z.object({
    ...editFields,
    type: z.literal('flashcards'),
    cards: z.array(flashcardSchema.extend({ originalIndex })).min(1).max(24),
  }),
  z.object({
    ...editFields,
    type: z.literal('roadmap'),
    steps: z.array(roadmapStepSchema.extend({ originalIndex })).min(1).max(24),
  }),
]);

export type ArtifactEdit = z.infer<typeof artifactEditSchema>;

export function artifactRevision(state?: Record<string, unknown>): number {
  const value = state?.contentRevision;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
