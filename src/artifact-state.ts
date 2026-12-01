import { artifactRevision } from '../shared/artifact-edit'
import type { Artifact } from './api'

type State = Artifact['state']

export type ArtifactStateMutation =
  | { type: 'set'; values: State }
  | { type: 'roadmap-step'; index: number; completed: boolean }
  | { type: 'simulation-parameter'; id: string; value: number }

export function artifactStatePatch(state: State, mutation: ArtifactStateMutation): State {
  if (mutation.type === 'roadmap-step') {
    const completed = Array.isArray(state.completed) ? state.completed : []
    if (completed.includes(mutation.index) === mutation.completed) return {}
    return {
      completed: mutation.completed ? [...completed, mutation.index] : completed.filter(index => index !== mutation.index),
    }
  }
  if (mutation.type === 'simulation-parameter') {
    const parameters = state.parameters as Record<string, number> | undefined
    if (parameters?.[mutation.id] === mutation.value) return {}
    return { parameters: { ...parameters, [mutation.id]: mutation.value } }
  }
  return Object.fromEntries(Object.entries(mutation.values).filter(([key, value]) => !Object.is(state[key], value) &&
    !(state.done === true && (key === 'choice' || key === 'draft'))))
}

type SavePatch = { revision: number; stateVersion: number; state: State }
type SaveResult = { status: 'saved' | 'conflict'; artifact: Artifact }
type Save = (id: string, patch: SavePatch) => Promise<SaveResult>
type Pending = { revision: number; mutation: ArtifactStateMutation }
type SaveIssue = { message: string; retryable: boolean }
type Entry = { confirmed: Artifact; pending: Pending[]; running?: Promise<void>; issue?: SaveIssue }

const contentChanged = 'This activity was edited in another tab. Review the updated activity and apply your change again.'
const saveFailed = 'Your changes are visible here but have not been saved. Retry to save them.'
const maxConflictRetries = 2

export async function saveArtifactState(id: string, patch: SavePatch): Promise<SaveResult> {
  const response = await fetch('/api/artifacts/' + id, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
    signal: AbortSignal.timeout(20_000),
  })
  if (response.ok || response.status === 409) {
    const body = await response.json()
    const artifact = response.ok ? body : body.code === 'artifact_state_conflict' ? body.artifact : undefined
    if (artifact?.id === id && Number.isSafeInteger(artifact.stateVersion) && artifact.stateVersion >= patch.stateVersion) {
      return { status: response.ok ? 'saved' : 'conflict', artifact: artifact as Artifact }
    }
  }
  throw new Error('Could not save this activity.')
}

export class ArtifactStateQueue {
  private readonly entries = new Map<string, Entry>()

  constructor(private readonly save: Save, private readonly changed: (confirmed?: Artifact) => void) {}

  observe(artifact: Artifact): Artifact {
    const entry = this.entries.get(artifact.id)
    if (!entry) {
      this.entries.set(artifact.id, { confirmed: artifact, pending: [] })
      return artifact
    }
    if (artifact.stateVersion > entry.confirmed.stateVersion) entry.confirmed = artifact
    return entry.confirmed
  }

  displayed(id: string): Artifact | undefined {
    const entry = this.entries.get(id)
    if (!entry) return undefined
    const { confirmed, pending } = entry
    const revision = artifactRevision(confirmed.state)
    const state = pending.reduce((current, operation) => operation.revision === revision
      ? { ...current, ...artifactStatePatch(current, operation.mutation) } : current, confirmed.state)
    return state === confirmed.state ? confirmed : { ...confirmed, state }
  }

  issue(id: string) {
    return this.entries.get(id)?.issue
  }

  enqueue(id: string, revision: number, mutation: ArtifactStateMutation) {
    const entry = this.entries.get(id)
    if (!entry) return
    entry.pending.push({ revision, mutation })
    this.changed()
    this.start(id, entry)
  }

  recover(id: string) {
    const entry = this.entries.get(id)
    if (!entry) return
    entry.issue = undefined
    this.changed()
    this.start(id, entry)
  }

  async finish(id: string) {
    const entry = this.entries.get(id)
    if (!entry) return
    while (entry.running) await entry.running
    if (entry.issue?.retryable) throw new Error(entry.issue.message)
  }

  clear() {
    this.entries.clear()
  }

  private start(id: string, entry: Entry) {
    if (entry.running || entry.issue?.retryable || !entry.pending.length) return
    entry.running = this.flush(id, entry).finally(() => {
      entry.running = undefined
      if (this.entries.get(id) === entry) this.start(id, entry)
    })
  }

  private async flush(id: string, entry: Entry) {
    let conflicts = 0
    while (entry.pending.length && this.entries.get(id) === entry) {
      const { revision, mutation } = entry.pending[0]
      const { state, stateVersion } = entry.confirmed
      if (revision !== artifactRevision(state)) {
        entry.pending.shift()
        entry.issue = { message: contentChanged, retryable: false }
        conflicts = 0
        this.changed()
        continue
      }
      const patch = artifactStatePatch(state, mutation)
      if (!Object.keys(patch).length) {
        entry.pending.shift()
        conflicts = 0
        this.changed()
        continue
      }
      try {
        const result = await this.save(id, { revision, stateVersion, state: patch })
        if (this.entries.get(id) !== entry) return
        const confirmed = this.observe(result.artifact)
        if (result.status === 'saved') {
          entry.pending.shift()
          conflicts = 0
        } else if (++conflicts > maxConflictRetries && revision === artifactRevision(confirmed.state)) {
          entry.issue = { message: saveFailed, retryable: true }
        }
        this.changed(confirmed)
        if (entry.issue?.retryable) return
      } catch {
        if (this.entries.get(id) !== entry) return
        if (revision !== artifactRevision(entry.confirmed.state)) continue
        entry.issue = { message: saveFailed, retryable: true }
        this.changed()
        return
      }
    }
  }
}
