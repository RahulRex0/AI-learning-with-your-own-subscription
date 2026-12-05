import type { Activity, Component, Mode, ProviderInfo, ProviderSelection } from '../shared/protocol'

export interface User { id: string; email: string | null; name: string; isGuest: boolean; chatgptLinked?: boolean }
export interface Settings {
  appearance: 'light' | 'dark' | 'system'
  defaultMode: Mode
  provider?: Omit<ProviderSelection, 'apiKey'> | null
  teachingStyle: string
  memoryEnabled: boolean
  pace?: string
  difficulty?: string
  explanationDepth?: 'adaptive' | 'brief' | 'detailed'
  deckDueOnly?: boolean
}
export interface Project { id: string; title: string; color: string; createdAt: string }
export interface Session {
  id: string; title: string; mode: Mode; projectId: string | null; parentSessionId: string | null
  archived: boolean; temporary: boolean; updatedAt: string
}
export interface Message {
  id: string; role: 'user' | 'assistant'; content: string; activity?: Activity | null
  provider?: string | null; model?: string | null; createdAt: string
}
export interface Artifact { id: string; sessionId: string; messageId: string; component: Component; state: Record<string, unknown>; stateVersion: number; updatedAt: string }
export interface Material { id: string; sessionId: string | null; projectId: string | null; name: string; mimeType: string; createdAt: string; content?: string }
export interface Note { id: string; sessionId: string | null; projectId: string | null; title: string; content: string; updatedAt: string }
export interface Knowledge {
  id: string; projectId: string | null; concept: string; mastery: number; evidenceCount: number; misconception: string | null; dueAt: string | null
  masteryStatus?: 'unassessed' | 'practicing' | 'provisional' | 'verified'
  verificationDueAt?: string | null
}
export interface Review { artifactId: string; cardIndex: number; dueAt: string; lastRating: string; repetitions: number }
export interface Workspace {
  user: User; settings: Settings; projects: Project[]; sessions: Session[]; artifacts: Artifact[]
  materials: Material[]; notes: Note[]; knowledge: Knowledge[]; reviews: Review[]
  providers: ProviderInfo[]; searchAvailable: boolean
}
export interface SessionDetail { session: Session; messages: Message[]; artifacts: Artifact[]; materials: Material[]; notes: Note[] }
type StreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'reasoning_summary'; text: string }
  | { type: 'done'; userMessage: Message; assistantMessage: Message; artifacts: Artifact[]; session: Session; answeredQuiz?: Artifact; continuedQuiz?: Artifact; notice?: string }
  | { type: 'error'; error: string; code?: string; details?: Record<string, number> }
export type SentMessage = Extract<StreamEvent, { type: 'done' }>
export type TurnStatus = { status: 'completed'; result: SentMessage } | { status: 'in-progress' | 'unknown' } | { status: 'interrupted'; stopped?: boolean }

export class HttpResponseError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly details?: Record<string, number>) { super(message) }
}

export class TurnResponseError extends Error {
  constructor(message: string, readonly code?: string, readonly details?: Record<string, number>) { super(message) }
}

export async function api<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch('/api' + path, {
    method, signal,
    ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) throw await responseError(res)
  return res.status === 204 ? undefined as T : await res.json() as T
}

async function responseError(res: Response) {
  try {
    const body = await res.json()
    if (typeof body.error === 'string') return new HttpResponseError(body.error, res.status, body.code, body.details)
  } catch {
    // Preserve the HTTP status when an intermediary returns a non-JSON response.
  }
  return new HttpResponseError(`Request failed (${res.status}).`, res.status)
}

export async function streamMessage(
  id: string,
  body: unknown,
  onDelta: (text: string) => void,
  signal: AbortSignal,
  onReasoningSummary?: (text: string) => void,
): Promise<SentMessage> {
  const res = await fetch(`/api/sessions/${id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  })
  if (!res.ok) throw await responseError(res)
  if (!res.body) throw new Error('The connection closed before the response started.')

  const decoder = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  let result: SentMessage | undefined
  const consume = (line: string) => {
    if (!line.trim()) return
    const event: StreamEvent = JSON.parse(line)
    if (event.type === 'delta') onDelta(event.text)
    if (event.type === 'reasoning_summary' && typeof event.text === 'string') onReasoningSummary?.(event.text)
    if (event.type === 'error') throw new TurnResponseError(event.error, event.code, event.details)
    if (event.type === 'done') result = event
  }
  try {
    while (true) {
      const { value, done } = await decoder.read()
      if (done) break
      const lines = (buffer + value).split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        consume(line)
        if (result) return result
      }
    }
    consume(buffer)
    if (!result) throw new Error('The connection closed before Study AI could confirm the reply.')
    return result
  } finally {
    await decoder.cancel().catch(() => undefined)
    decoder.releaseLock()
  }
}

export function turnStatus(sessionId: string, requestId: string) {
  return api<TurnStatus>(`/sessions/${sessionId}/turns/${requestId}`, 'GET', undefined, AbortSignal.timeout(4_000))
}

export function stopTurn(sessionId: string, requestId: string) {
  return api<void>(`/sessions/${sessionId}/turns/${requestId}`, 'DELETE', undefined, AbortSignal.timeout(4_000))
}

export async function encodeFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Could not read this file.'))
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
    reader.readAsDataURL(file)
  })
}
