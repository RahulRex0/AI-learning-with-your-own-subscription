import { z } from 'zod'
import { credentialSourceSchema, learnerMessageLimit, modeSchema, providerIdSchema, reasoningEfforts } from '../shared/protocol'
import { quizOptionsSchema } from '../shared/quiz'

const draftSchema = z.object({
  value: z.string().max(learnerMessageLimit), materialIds: z.array(z.string()).max(10), unuploadedFiles: z.number().int().min(0).max(4),
  mode: modeSchema, quizOptions: quizOptionsSchema, sourcesOnly: z.boolean(), search: z.boolean(), searchQuery: z.string().max(400),
  projectId: z.string().optional(), parentSessionId: z.string().optional(), temporary: z.boolean(),
  teachingReviewConceptId: z.uuid().optional(),
  provider: z.object({
    id: providerIdSchema, model: z.string(), reasoningEffort: z.enum(reasoningEfforts).optional(),
    credentialSource: credentialSourceSchema.optional(),
  }).optional(),
})
const draftEntrySchema = z.object({
  draft: draftSchema, revision: z.uuid(), clientSessionId: z.uuid().optional(), pendingMaterialIds: z.array(z.uuid()).max(10).optional(),
})
const quizDraftSchema = z.object({ value: z.string().max(2000), serverDraft: z.string().max(2000) })
const attemptSchema = z.object({ id: z.uuid(), fingerprint: z.string(), draftRevision: z.uuid().optional() })
const attemptsSchema = z.array(attemptSchema).max(12)

export type ComposerDraft = z.infer<typeof draftSchema>
export type DraftEntry = z.infer<typeof draftEntrySchema>
export type PendingTurn = z.infer<typeof attemptSchema>

const storageKey = (accountId: string, kind: 'draft' | 'turns' | 'quiz-draft', id?: string) =>
  `study-ai:${accountId}:${kind}:${id ?? 'new'}`

function read<T>(key: string, schema: z.ZodType<T>): T | undefined {
  try {
    const raw = window.sessionStorage.getItem(key)
    if (!raw) return undefined
    const parsed = schema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
  } catch { return undefined }
}

function write(key: string, value?: unknown) {
  try {
    if (value === undefined) window.sessionStorage.removeItem(key)
    else window.sessionStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Continue studying if browser storage is unavailable or full.
  }
}

export function newRequestId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function readDraft(accountId: string, sessionId?: string) {
  return read(storageKey(accountId, 'draft', sessionId), draftEntrySchema)
}

export function saveDraft(accountId: string, sessionId: string | undefined, draft: ComposerDraft, clientSessionId?: string, pendingMaterialIds?: string[]) {
  const key = storageKey(accountId, 'draft', sessionId)
  const previous = readDraft(accountId, sessionId)
  const provisionalId = clientSessionId ?? previous?.clientSessionId
  const pending = pendingMaterialIds ?? previous?.pendingMaterialIds
  if (!draft.value && !draft.materialIds.length && !draft.unuploadedFiles && !draft.teachingReviewConceptId && !provisionalId && !pending?.length) {
    write(key)
    return undefined
  }
  // Zod puts saved fields in schema order. Compare a normalized snapshot to retain its revision.
  const parsed = draftSchema.safeParse(draft)
  if (!parsed.success) return undefined
  const normalized = parsed.data
  const existingRevision = previous && JSON.stringify(previous.draft) === JSON.stringify(normalized) ? previous.revision : undefined
  const result = { draft: normalized, revision: existingRevision ?? newRequestId(), clientSessionId: provisionalId, pendingMaterialIds: pending }
  write(key, result)
  return result
}

export function clearDraft(accountId: string, sessionId?: string, expectedRevision?: string) {
  if (expectedRevision && readDraft(accountId, sessionId)?.revision !== expectedRevision) return false
  write(storageKey(accountId, 'draft', sessionId))
  return true
}

export function readQuizDraft(accountId: string, artifactId: string, serverDraft: string) {
  const draft = read(storageKey(accountId, 'quiz-draft', artifactId), quizDraftSchema)
  return draft?.serverDraft === serverDraft ? draft.value : undefined
}

export function saveQuizDraft(accountId: string, artifactId: string, draft?: z.infer<typeof quizDraftSchema>) {
  write(storageKey(accountId, 'quiz-draft', artifactId), draft)
}

export async function fingerprintRequest(value: unknown) {
  if (!crypto.subtle) return undefined
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function pendingTurns(accountId: string, sessionId: string) {
  return read(storageKey(accountId, 'turns', sessionId), attemptsSchema) ?? []
}

export function saveTurn(accountId: string, sessionId: string, turn: PendingTurn) {
  const previous = pendingTurns(accountId, sessionId).filter(item => item.id !== turn.id)
  write(storageKey(accountId, 'turns', sessionId), [...previous, turn].slice(-12))
}

export function forgetTurn(accountId: string, sessionId: string, requestId: string) {
  const remaining = pendingTurns(accountId, sessionId).filter(item => item.id !== requestId)
  write(storageKey(accountId, 'turns', sessionId), remaining.length ? remaining : undefined)
}
