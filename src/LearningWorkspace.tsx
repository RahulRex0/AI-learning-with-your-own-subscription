import {
  ArrowLeft, ArrowRight, BookOpen, Check, ChevronDown, ClipboardList, Download, ExternalLink,
  Eye, FileText, GitFork, Layers3, Lightbulb, Maximize2, Minimize2, Pencil, Route, SlidersHorizontal,
  Sparkles, X,
} from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkMath from 'remark-math'
import { artifactRevision, type ArtifactEdit } from '../shared/artifact-edit'
import type { Component } from '../shared/protocol'
import { quizRunSchema, type QuizSummary } from '../shared/quiz'
import { ArtifactEditor } from './ArtifactEditor'
import type { ArtifactStateMutation } from './artifact-state'
import { readQuizDraft, saveQuizDraft } from './retry-state'
import { teachingCheckLabels, type TeachingCheckPurpose } from './study'
import './workspace.css'

type ComponentType = Component['type']
type Rating = 'again' | 'hard' | 'good' | 'easy'

export interface MaterialArtifact {
  type: 'material'
  title: string
  text: string
  subtitle?: string
}

export interface NoteArtifact {
  type: 'note'
  title: string
  text?: string
}

export interface WorkspaceArtifact {
  id: string
  data: Component | MaterialArtifact | NoteArtifact
  state?: Record<string, unknown>
}

export type WorkspaceAction =
  | { type: 'review'; cardIndex: number; rating: Rating }
  | { type: 'study' | 'flashcards' | 'quiz' | 'adaptive' | 'discuss'; topic: string }
  | { type: 'quiz-next' }
  | { type: 'quiz-interaction'; action: 'hint' | 'answer' | 'reveal' | 'skip'; answer?: number | string }

interface WorkspaceProps {
  artifact: WorkspaceArtifact
  onPatch: (mutation: ArtifactStateMutation) => void
  onAction?: (action: WorkspaceAction) => void | Promise<void>
  onEdit?: (edit: ArtifactEdit) => Promise<void>
  onQuizSummary?: (id: string) => Promise<QuizSummary>
  draftAccountId?: string
  saveIssue?: { message: string; retryable: boolean; recover: () => void }
  initialDueOnly?: boolean
  onClose?: () => void
  onExpand?: () => void
  expanded?: boolean
  className?: string
}

const artifactLabels = {
  flashcards: 'Flashcards',
  roadmap: 'Roadmap',
  quiz: 'Knowledge check',
  simulation: 'Simulation',
  sources: 'Research sources',
  graph: 'Interactive graph',
  'concept-map': 'Concept map',
  material: 'Study material',
  note: 'Study note',
} satisfies Record<ComponentType | 'material' | 'note', string>

const artifactIcons = {
  flashcards: Layers3,
  roadmap: Route,
  quiz: ClipboardList,
  simulation: SlidersHorizontal,
  sources: BookOpen,
  graph: SlidersHorizontal,
  'concept-map': GitFork,
  material: FileText,
  note: FileText,
} satisfies Record<ComponentType | 'material' | 'note', typeof FileText>

function numeric(value: unknown, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function textValue(value: unknown, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function recordValue(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function adaptiveCheckPurpose(state?: Record<string, unknown>): TeachingCheckPurpose | undefined {
  const { purpose } = recordValue(state?.adaptive)
  if (typeof purpose === 'string' && Object.hasOwn(teachingCheckLabels, purpose)) return purpose as TeachingCheckPurpose
}

function download(filename: string, contents: string, type = 'text/plain;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([contents], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

export function ArtifactCard({ artifact, onOpen }: { artifact: WorkspaceArtifact; onOpen: () => void }) {
  const { data } = artifact
  const Icon = artifactIcons[data.type]
  const purpose = data.type === 'quiz' ? adaptiveCheckPurpose(artifact.state) : undefined
  const details = data.type === 'flashcards' ? `${data.cards.length} cards`
    : data.type === 'roadmap' ? `${data.steps.length} milestones`
    : data.type === 'sources' ? `${data.sources.length} sources`
    : purpose ? teachingCheckLabels[purpose] : artifactLabels[data.type]

  return (
    <button type="button" className="lw-artifact-card" onClick={onOpen}>
      <span className="lw-artifact-icon"><Icon size={19} /></span>
      <span><strong>{data.title}</strong><small>{details}</small></span>
      <ArrowRight size={16} className="lw-card-arrow" />
    </button>
  )
}

export function LearningWorkspace({
  artifact, onPatch, onAction, onEdit, onQuizSummary, draftAccountId, saveIssue, initialDueOnly, onClose, onExpand, expanded, className = '',
}: WorkspaceProps) {
  const { data, state = {} } = artifact
  const [editing, setEditing] = useState(false)
  const editable = data.type === 'flashcards' || data.type === 'roadmap'
  const editLabel = data.type === 'flashcards' ? 'Edit deck' : 'Edit roadmap'
  const Icon = artifactIcons[data.type]
  const ExpandIcon = expanded ? Minimize2 : Maximize2
  const purpose = data.type === 'quiz' ? adaptiveCheckPurpose(state) : undefined

  return (
    <section className={`lw-panel ${className}`} aria-label={artifactLabels[data.type]}>
      <header className="lw-header">
        <span className="lw-artifact-icon"><Icon size={18} /></span>
        <div><span className="lw-eyebrow">{purpose ? teachingCheckLabels[purpose] : artifactLabels[data.type]}</span><h2>{data.title}</h2></div>
        <div className="lw-header-actions">
          {editable && onEdit && (
            <button type="button" className="lw-icon-button" aria-label={editLabel} title={editLabel}
              disabled={editing} onClick={() => setEditing(true)}><Pencil size={16} /></button>
          )}
          {onExpand && (
            <button type="button" className="lw-icon-button" title={expanded ? 'Restore workspace' : 'Expand workspace'}
              aria-label={expanded ? 'Restore workspace' : 'Expand workspace'} onClick={onExpand}>
              <ExpandIcon size={16} />
            </button>
          )}
          {onClose && (
            <button type="button" className="lw-icon-button" title="Close workspace" aria-label="Close workspace" onClick={onClose}>
              <X size={18} />
            </button>
          )}
        </div>
      </header>
      <div className="lw-body" key={artifact.id}>
        {saveIssue && <>
          <p className="lw-feedback lw-wrong" role="alert">{saveIssue.message}</p>
          <button type="button" className="lw-secondary" onClick={saveIssue.recover}>
            {saveIssue.retryable ? 'Retry saving changes' : 'Dismiss save notice'}
          </button>
        </>}
        {editing && editable && onEdit && <ArtifactEditor data={data} revision={artifactRevision(state)} onSave={onEdit} onClose={() => setEditing(false)} />}
        {!editing && data.type === 'flashcards' && <Deck data={data} state={state} initialDueOnly={initialDueOnly} onPatch={onPatch} onAction={onAction} />}
        {!editing && data.type === 'roadmap' && <Roadmap data={data} state={state} onPatch={onPatch} onAction={onAction} />}
        {data.type === 'quiz' && <Quiz data={data} state={state} onPatch={onPatch} onAction={onAction} purpose={purpose} artifactId={artifact.id} draftAccountId={draftAccountId}
          loadSummary={onQuizSummary ? () => onQuizSummary(artifact.id) : undefined} />}
        {data.type === 'simulation' && <Simulation data={data} state={state} onPatch={onPatch} onAction={onAction} />}
        {data.type === 'graph' && <Graph data={data} state={state} onPatch={onPatch} />}
        {data.type === 'concept-map' && <ConceptMap data={data} state={state} onPatch={onPatch} onAction={onAction} />}
        {data.type === 'sources' && <Sources data={data} />}
        {data.type === 'material' && <Material data={data} onAction={onAction} />}
        {data.type === 'note' && <Note data={data} state={state} onPatch={onPatch} onAction={onAction} />}
      </div>
    </section>
  )
}

type ArtifactData<T extends ComponentType> = Extract<Component, { type: T }>
type InteractiveProps<T extends ComponentType> = {
  data: ArtifactData<T>
  state: Record<string, unknown>
  onPatch: WorkspaceProps['onPatch']
  onAction?: WorkspaceProps['onAction']
}

const suppressedCardElements = [
  'a', 'img', 'input', 'hr', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote',
]

const ratings = [
  { key: 'again', label: 'Again' },
  { key: 'hard', label: 'Hard' },
  { key: 'good', label: 'Good' },
  { key: 'easy', label: 'Easy' },
] as const

function Deck({ data, state, onPatch, onAction, initialDueOnly = false }: InteractiveProps<'flashcards'> & { initialDueOnly?: boolean }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [reviewOnly, setReviewOnly] = useState(initialDueOnly)
  const schedule = recordValue(state.schedule)
  const queue = data.cards.map((card, index) => ({ card, index, due: recordValue(schedule[index]).dueAt }))
  const due = queue.filter(item => typeof item.due !== 'string' || Date.parse(item.due) <= Date.now())
  const visible = reviewOnly ? due : queue
  const position = Math.max(0, visible.findIndex(item => item.index === numeric(state.index)))
  const entry = visible[position]
  const touchOrigin = useRef({ x: 0, y: 0, moved: false })
  const revealed = state.revealed === true

  function move(offset: number) {
    const target = visible[Math.max(0, Math.min(visible.length - 1, position + offset))]
    if (target) onPatch({ type: 'set', values: { index: target.index, revealed: false } })
  }

  async function rate(rating: Rating) {
    if (!onAction || !entry || pending) return
    setPending(true)
    setError('')
    try {
      await onAction({ type: 'review', cardIndex: entry.index, rating })
      const nextPosition = reviewOnly ? (position + 1 < visible.length ? position + 1 : Math.max(0, position - 1)) : (position + 1) % visible.length
      onPatch({ type: 'set', values: { index: visible[nextPosition].index, revealed: false } })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save this review.')
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      <div className="lw-row lw-deck-summary">
        <span>{due.length} due · {data.cards.length} cards</span>
        <button type="button" className="lw-link-button" disabled={pending} onClick={() => {
          setReviewOnly(value => !value)
          onPatch({ type: 'set', values: { index: reviewOnly ? 0 : due[0]?.index ?? 0, revealed: false } })
        }}>{reviewOnly ? 'Show all' : 'Due only'}</button>
      </div>
      {entry ? (
        <>
          <div className="lw-progress" role="progressbar" aria-label="Cards browsed" aria-valuemin={0} aria-valuemax={visible.length} aria-valuenow={position + 1}>
            <span style={{ width: `${100 * (position + 1) / visible.length}%` }} />
          </div>
          <button type="button" className={`lw-flip-card ${revealed ? 'lw-revealed' : ''}`}
            onClick={event => {
              if (!touchOrigin.current.moved || event.detail === 0) {
                onPatch({ type: 'set', values: { index: entry.index, revealed: !revealed } })
              }
              touchOrigin.current.moved = false
            }}
            onTouchStart={event => {
              const touch = event.touches[0]
              touchOrigin.current = { x: touch.clientX, y: touch.clientY, moved: false }
            }}
            onTouchEnd={event => {
              const touch = event.changedTouches[0]
              const offset = touch.clientX - touchOrigin.current.x
              if (Math.abs(offset) > 45 && Math.abs(offset) > Math.abs(touch.clientY - touchOrigin.current.y)) {
                touchOrigin.current.moved = true
                move(offset < 0 ? 1 : -1)
              }
            }}
            onKeyDown={event => {
              if (event.key === 'ArrowLeft') { event.preventDefault(); move(-1) }
              if (event.key === 'ArrowRight') { event.preventDefault(); move(1) }
              const rating = ratings[Number(event.key) - 1]
              if (revealed && rating && onAction) { event.preventDefault(); void rate(rating.key) }
            }}>
            <span className="lw-eyebrow">{revealed ? 'Answer' : 'Question'}</span>
            <span className="lw-card-content">
              <ReactMarkdown skipHtml unwrapDisallowed disallowedElements={suppressedCardElements}
                components={{ p: ({ children }) => <span>{children}</span> }}
                remarkPlugins={[remarkMath]} rehypePlugins={[rehypeKatex]}>
                {revealed ? entry.card.back : entry.card.front}
              </ReactMarkdown>
            </span>
            <small><Eye size={14} /> {revealed ? 'Show question' : 'Reveal answer'}</small>
          </button>
          <div className="lw-row lw-deck-controls">
            <button type="button" className="lw-icon-button lw-bordered" aria-label="Previous card" onClick={() => move(-1)} disabled={position === 0 || pending}><ArrowLeft size={17} /></button>
            <span>Card {position + 1} of {visible.length}</span>
            <button type="button" className="lw-icon-button lw-bordered" aria-label="Next card" onClick={() => move(1)} disabled={position >= visible.length - 1 || pending}><ArrowRight size={17} /></button>
          </div>
          {revealed && onAction && (
            <div className="lw-ratings" aria-label="Rate your recall">
              {ratings.map(({ key, label }, index) => <button type="button" key={key} className={`lw-rating lw-rating-${key}`} title={`${label} (${index + 1})`} onClick={() => void rate(key)} disabled={pending}>{label}</button>)}
            </div>
          )}
          {typeof entry.due === 'string' && (
            <p className="lw-caption">Next review {new Date(entry.due).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</p>
          )}
          {error && <p className="lw-feedback lw-wrong" role="alert">{error}</p>}
          {onAction && <button type="button" className="lw-secondary" onClick={() => void onAction({ type: 'discuss', topic: `Help me understand this flashcard: ${entry.card.front}` })}><Sparkles size={15} /> Explain this card</button>}
        </>
      ) : <p className="lw-empty">You’re caught up on reviews.</p>}
      <button type="button" className="lw-secondary" onClick={() => {
        const rows = data.cards.map(card => [card.front, card.back]
          .map(value => value.replaceAll(/\s+/g, ' ').trim()).join('\t'))
        download('study-ai-flashcards.tsv', rows.join('\n'), 'text/tab-separated-values;charset=utf-8')
      }}><Download size={15} /> Export deck (TSV)</button>
    </>
  )
}

export function roadmapCurrentStep(steps: readonly unknown[], completed: unknown) {
  const finished = Array.isArray(completed) ? completed : []
  return steps.findIndex((_, index) => !finished.includes(index))
}

function Roadmap({ data, state, onPatch, onAction }: InteractiveProps<'roadmap'>) {
  const completed = Array.isArray(state.completed) ? state.completed.filter(item => Number.isInteger(item)) as number[] : []
  const current = state.adaptivePlan === true ? roadmapCurrentStep(data.steps, completed) : -1
  const open = numeric(state.expanded, Math.max(0, current))

  return (
    <>
      <div className="lw-row lw-deck-summary"><span>Learning milestones</span><strong>{completed.length}/{data.steps.length} complete</strong></div>
      <div className="lw-progress" role="progressbar" aria-label="Roadmap progress" aria-valuemin={0} aria-valuemax={data.steps.length} aria-valuenow={completed.length}>
        <span style={{ width: `${100 * completed.length / Math.max(1, data.steps.length)}%` }} />
      </div>
      <ol className="lw-steps">
        {data.steps.map((step, index) => {
          const done = completed.includes(index)
          return (
            <li className={`lw-step ${done ? 'lw-step-done' : ''}`} key={`${index}-${step.title}`}>
              <button type="button" className="lw-step-toggle" aria-expanded={index === open} aria-current={index === current ? 'step' : undefined}
                onClick={() => onPatch({ type: 'set', values: { expanded: index === open ? -1 : index } })}>
                <span className="lw-step-number">{done ? <Check size={16} /> : index + 1}</span>
                <span><strong>{step.title}</strong>{step.minutes && <small>{step.minutes} min</small>}</span>
                <ChevronDown size={16} className="lw-step-chevron" />
              </button>
              {index === open && (
                <div className="lw-step-detail">
                  <p>{step.description}</p>
                  {!!step.prerequisites?.length && <p className="lw-caption">Prerequisites · {step.prerequisites.join(', ')}</p>}
                  <div className="lw-action-wrap">
                    {onAction && ([
                      ['study', 'Study'],
                      ['flashcards', 'Make cards'],
                      ['quiz', 'Take a quiz'],
                      ['adaptive', 'Study adaptively'],
                    ] as const).map(([type, label]) => (
                      <button type="button" className="lw-secondary" key={type}
                        onClick={() => void onAction({ type, topic: step.concept ?? step.title })}>{label}</button>
                    ))}
                    <button type="button" className="lw-secondary" aria-pressed={done}
                      onClick={() => onPatch({ type: 'roadmap-step', index, completed: !done })}>
                      <Check size={15} /> {done ? 'Mark incomplete' : 'Mark complete'}
                    </button>
                  </div>
                </div>
              )}
            </li>
          )
        })}
      </ol>
    </>
  )
}

function Quiz({ data, state, onPatch, onAction, purpose, loadSummary, artifactId, draftAccountId }: InteractiveProps<'quiz'> & {
  purpose?: TeachingCheckPurpose; loadSummary?: () => Promise<QuizSummary>; artifactId: string; draftAccountId?: string
}) {
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const serverDraft = textValue(state.draft)
  const [editedDraft, setEditedDraft] = useState(() => draftAccountId ? readQuizDraft(draftAccountId, artifactId, serverDraft) : undefined)
  const draft = editedDraft ?? serverDraft
  const [summary, setSummary] = useState<QuizSummary>()
  const questionId = useId()
  const choice = numeric(state.choice, numeric(state.answer, -1))
  const attempts = numeric(state.attempts)
  const hintCount = numeric(state.hintCount)
  const correctIndex = numeric(state.correctIndex, -1)
  const finished = state.done === true
  const correct = state.correct === true
  const hasOptions = data.options.length > 0
  const hasAnswer = hasOptions ? choice >= 0 : draft.trim().length > 0
  const alreadySubmitted = state.correct === false && (hasOptions ? state.answer === choice : state.writtenAnswer === draft.trim())
  const canHint = hintCount < 3 && state.canHint !== false
  const feedback = textValue(state.feedback)
  const run = quizRunSchema.safeParse(state.quizRun).data
  const finalQuestion = Boolean(run && run.number === run.options.length)

  useEffect(() => {
    if (finished && draftAccountId) saveQuizDraft(draftAccountId, artifactId)
  }, [finished, draftAccountId, artifactId])

  async function interact(action: 'hint' | 'answer' | 'reveal' | 'skip') {
    if (!onAction || (action === 'answer' && (!hasAnswer || alreadySubmitted)) || pending || finished) return
    setError('')
    setPending(action)
    try {
      await onAction({
        type: 'quiz-interaction',
        action,
        answer: action === 'answer' ? (hasOptions ? choice : draft.trim()) : undefined,
      })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save this quiz activity.')
    } finally {
      setPending('')
    }
  }

  async function advance() {
    if (pending || (finalQuestion ? !loadSummary : !onAction)) return
    setError('')
    setPending('next')
    try {
      if (finalQuestion) setSummary(await loadSummary?.())
      else await onAction?.({ type: 'quiz-next' })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : finalQuestion ? 'Could not load the quiz results.' : 'Could not load the next question.')
    } finally {
      setPending('')
    }
  }

  return (
    <>
      {run && <p className="lw-caption lw-quiz-progress">Question {run.number}{run.options.length ? ` of ${run.options.length}` : ''}</p>}
      {purpose === 'delayed' && !finished && <p className="lw-caption">Answer independently on your first attempt to verify retention.</p>}
      <p className="lw-quiz-question" id={questionId}>{data.question}</p>
      <form onSubmit={event => { event.preventDefault(); void interact('answer') }}>
        {hasOptions ? (
          <div className="lw-options" role="radiogroup" aria-labelledby={questionId}>
            {data.options.map((option, index) => {
              const showCorrect = finished && index === correctIndex
              const selected = choice === index
              return (
                <label className={`lw-option ${selected ? 'lw-selected' : ''} ${showCorrect ? 'lw-option-correct' : ''}`} key={`${index}-${option}`}>
                  <input type="radio" name={questionId} checked={selected} disabled={finished || !!pending}
                    onChange={() => onPatch({ type: 'set', values: { choice: index } })} />
                  <span className="lw-option-letter">{showCorrect ? <Check size={15} /> : String.fromCharCode(65 + index)}</span>
                  <span className="lw-option-text">{option}</span>
                </label>
              )
            })}
          </div>
        ) : (
          <textarea className="lw-note-input" aria-labelledby={questionId} value={finished ? textValue(state.writtenAnswer, draft) : draft} disabled={finished || !!pending}
            placeholder="Write your answer…" maxLength={2_000}
            onChange={event => {
              const value = event.target.value
              setEditedDraft(value)
              if (draftAccountId) saveQuizDraft(draftAccountId, artifactId, { value, serverDraft })
            }} onBlur={() => {
              if (editedDraft === undefined) return
              onPatch({ type: 'set', values: { draft: editedDraft } })
              setEditedDraft(undefined)
            }} />
        )}
        {typeof state.hint === 'string' && <p className="lw-feedback lw-hint" role="status"><Lightbulb size={16} /> {state.hint}</p>}
        {feedback && <p className={`lw-feedback ${finished && correct ? 'lw-success' : finished ? 'lw-hint' : 'lw-wrong'}`} role="status">{feedback}</p>}
        {error && <p className="lw-feedback lw-wrong" role="alert">{error}</p>}
        <div className="lw-action-wrap lw-quiz-actions">
          {!finished && <button type="submit" className="lw-primary" disabled={!hasAnswer || !!pending || !onAction || alreadySubmitted}>{pending === 'answer' ? 'Checking…' : 'Check answer'}</button>}
          {!finished && !!onAction && canHint && (
            <button type="button" className="lw-secondary" onClick={() => void interact('hint')} disabled={!!pending}>
              <Lightbulb size={15} /> {hintCount ? 'Another hint' : 'Get a hint'}
            </button>
          )}
          {!finished && onAction && <button type="button" className="lw-link-button" disabled={!!pending} onClick={() => void interact('reveal')}>Reveal answer</button>}
          {!finished && onAction && <button type="button" className="lw-link-button" disabled={!!pending} onClick={() => void interact('skip')}>Skip question</button>}
          {finished && !summary && (finalQuestion ? loadSummary : onAction) && <button type="button" className="lw-primary" disabled={!!pending} onClick={() => void advance()}>
            {finalQuestion ? pending === 'next' ? 'Loading results…' : 'View quiz results' : pending === 'next' ? 'Loading next question…' : 'Next question'} <ArrowRight size={16} />
          </button>}
        </div>
      </form>
      {summary && <section className="lw-quiz-results" aria-label="Quiz results" aria-live="polite">
        <h3>Quiz results</h3>
        <p>{summary.total} questions completed</p>
        <dl>
          <div><dt>Correct independently</dt><dd>{summary.independent}</dd></div>
          <div><dt>Correct with hints or retries</dt><dd>{summary.supported}</dd></div>
          <div><dt>Partially correct</dt><dd>{summary.partial}</dd></div>
          <div><dt>Incorrect</dt><dd>{summary.incorrect}</dd></div>
          <div><dt>Answer revealed</dt><dd>{summary.revealed}</dd></div>
          <div><dt>Skipped</dt><dd>{summary.skipped}</dd></div>
        </dl>
        {summary.strengths.length > 0 && <p><strong>Strengths</strong> {summary.strengths.join(', ')}</p>}
        {summary.review.length > 0 && <p><strong>Review</strong> {summary.review.join(', ')}</p>}
        <p>{summary.nextStep}</p>
      </section>}
    </>
  )
}

type Point = { x: number; y: number }

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })

function displayNumber(value: number) {
  return Math.abs(value) > 10_000 || (value !== 0 && Math.abs(value) < 0.01)
    ? value.toExponential(1) : numberFormat.format(value)
}

function domain(values: number[], includeZero: boolean): [number, number] {
  const extent = includeZero ? [...values, 0] : values
  const min = Math.min(...extent)
  const max = Math.max(...extent)
  if (min !== max) return [min, max]
  const padding = Math.max(1, Math.abs(min) * 0.2)
  return [min - padding, max + padding]
}

function Plot({
  points, xLabel, yLabel, selected, includeZero = false, baseline = [], marker,
}: {
  points: Point[]; xLabel: string; yLabel: string; selected?: number
  includeZero?: boolean; baseline?: Point[]; marker?: Point
}) {
  const titleId = useId()
  const all = [...points, ...baseline]
  const [minX, maxX] = domain(all.map(point => point.x), includeZero)
  const [minY, maxY] = domain(all.map(point => point.y), includeZero)
  const xDomain = maxX - minX
  const yDomain = maxY - minY
  const x = (value: number) => 50 + (value - minX) / xDomain * 271
  const y = (value: number) => 165 - (value - minY) / yDomain * 133
  const point = marker ?? (selected === undefined ? undefined : points[selected])
  const ticks = [0, 0.25, 0.5, 0.75, 1]

  return (
    <figure className="lw-plot">
      <figcaption>{yLabel}</figcaption>
      <svg viewBox="0 0 336 197" role="img" aria-labelledby={titleId}>
        <title id={titleId}>{yLabel} by {xLabel}{point ? `. Selected point ${displayNumber(point.x)}, ${displayNumber(point.y)}.` : ''}</title>
        {ticks.map(tick => {
          const yValue = minY + yDomain * tick
          const yPixel = y(yValue)
          return <g key={tick}>
            <line className="lw-grid-line" x1={50} x2={321} y1={yPixel} y2={yPixel} />
            <text className="lw-tick" x={43} y={yPixel + 3} textAnchor="end">{displayNumber(yValue)}</text>
          </g>
        })}
        {ticks.map(tick => {
          const xValue = minX + xDomain * tick
          const xPixel = x(xValue)
          return <g key={tick}>
            <line className="lw-grid-line" x1={xPixel} x2={xPixel} y1={32} y2={165} />
            <text className="lw-tick" x={xPixel} y={183} textAnchor="middle">{displayNumber(xValue)}</text>
          </g>
        })}
        <path className="lw-axis" d="M 50 32 V 165 H 321" />
        {point && <line className="lw-probe-line" x1={x(point.x)} y1={y(point.y)} x2={x(point.x)} y2={165} />}
        {!!baseline.length && <polyline className="lw-baseline" points={baseline.map(p => `${x(p.x)},${y(p.y)}`).join(' ')} />}
        <polyline className="lw-plot-series" points={points.map(p => `${x(p.x)},${y(p.y)}`).join(' ')} />
        {point && <circle className="lw-plot-point" cx={x(point.x)} cy={y(point.y)} r={5} />}
      </svg>
      <div className="lw-axis-caption">{xLabel}</div>
      {!!baseline.length && <div className="lw-chart-key"><span>Current</span><span>Starting settings</span></div>}
    </figure>
  )
}

function Slider({ label, unit, value, min, max, step = 1, onChange, onCommit }: {
  label: string; unit: string; value: number; min: number; max: number; step?: number
  onChange: (value: number) => void
  onCommit: (value: number) => void
}) {
  return (
    <label className="lw-slider">
      <span className="lw-row"><strong>{label}</strong><span>{displayNumber(value)}{unit && ` ${unit}`}</span></span>
      <input type="range" min={min} max={max} step={step} value={value}
        onChange={event => onChange(event.target.valueAsNumber)}
        onPointerUp={event => onCommit(event.currentTarget.valueAsNumber)}
        onKeyUp={event => onCommit(event.currentTarget.valueAsNumber)}
        onBlur={event => onCommit(event.currentTarget.valueAsNumber)}
        aria-valuetext={`${displayNumber(value)} ${unit}`} />
    </label>
  )
}

const controls = {
  velocity: [
    { id: 'acceleration', label: 'Acceleration', unit: 'm/s²', initial: 2, min: -5, max: 10, step: 0.5 },
    { id: 'velocity', label: 'Initial velocity', unit: 'm/s', initial: 0, min: -10, max: 20, step: 1 },
  ],
  'cardiac-output': [
    { id: 'rate', label: 'Heart rate', unit: 'bpm', initial: 70, min: 40, max: 160, step: 1 },
    { id: 'volume', label: 'Stroke volume', unit: 'mL', initial: 70, min: 25, max: 150, step: 1 },
  ],
  projectile: [
    { id: 'speed', label: 'Launch speed', unit: 'm/s', initial: 20, min: 5, max: 40, step: 1 },
    { id: 'angle', label: 'Launch angle', unit: '°', initial: 45, min: 5, max: 85, step: 1 },
    { id: 'gravity', label: 'Gravity', unit: 'm/s²', initial: 9.8, min: 1, max: 20, step: 0.1 },
  ],
} as const

function calculateSimulation(kind: ArtifactData<'simulation'>['kind'], values: Record<string, number>) {
  if (kind === 'velocity') {
    return {
      xLabel: 'Time (s)', yLabel: 'Velocity (m/s)',
      points: Array.from({ length: 11 }, (_, x) => ({ x, y: values.velocity + values.acceleration * x })),
      readout: `At 10 s, velocity is ${displayNumber(values.velocity + values.acceleration * 10)} m/s.`,
    }
  }
  if (kind === 'cardiac-output') {
    return {
      xLabel: 'Heart rate (bpm)', yLabel: 'Cardiac output (L/min)',
      points: Array.from({ length: 13 }, (_, index) => {
        const x = 40 + index * 10
        return { x, y: x * values.volume / 1_000 }
      }),
      marker: { x: values.rate, y: values.rate * values.volume / 1_000 },
      readout: `At this heart rate, cardiac output is ${displayNumber(values.rate * values.volume / 1_000)} L/min.`,
    }
  }
  const radians = values.angle * Math.PI / 180
  const horizontal = values.speed * Math.cos(radians)
  const vertical = values.speed * Math.sin(radians)
  const duration = 2 * vertical / values.gravity
  return {
    xLabel: 'Distance (m)', yLabel: 'Height (m)',
    points: Array.from({ length: 41 }, (_, index) => {
      const time = duration * index / 40
      return { x: horizontal * time, y: Math.max(0, vertical * time - values.gravity * time ** 2 / 2) }
    }),
    readout: `Range ${displayNumber(horizontal * duration)} m · Maximum height ${displayNumber(vertical ** 2 / (2 * values.gravity))} m.`,
  }
}

function Simulation({ data, state, onPatch, onAction }: InteractiveProps<'simulation'>) {
  const parameters = controls[data.kind]
  const [preview, setPreview] = useState<{ id: string; value: number }>()
  const values = Object.fromEntries(parameters.map(parameter => [
    parameter.id, preview?.id === parameter.id ? preview.value
      : Math.max(parameter.min, Math.min(parameter.max, numeric(recordValue(state.parameters)[parameter.id], parameter.initial))),
  ]))
  const initial = Object.fromEntries(parameters.map(parameter => [parameter.id, parameter.initial]))
  const { xLabel, yLabel, points, readout, marker } = calculateSimulation(data.kind, values)
  const changed = parameters.some(parameter => values[parameter.id] !== parameter.initial)
  const baseline = changed ? calculateSimulation(data.kind, initial).points : []

  return (
    <>
      {data.description && <p className="lw-description">{data.description}</p>}
      <Plot points={points} xLabel={xLabel} yLabel={yLabel} marker={marker} baseline={baseline} includeZero={data.kind !== 'cardiac-output'} />
      <p className="lw-feedback lw-hint">{readout}</p>
      {parameters.map(parameter => (
        <Slider key={parameter.id} {...parameter} value={values[parameter.id]}
          onChange={value => setPreview({ id: parameter.id, value })}
          onCommit={value => {
            if (preview?.id !== parameter.id) return
            onPatch({ type: 'simulation-parameter', id: parameter.id, value })
            setPreview(undefined)
          }} />
      ))}
      {onAction && <button type="button" className="lw-secondary" onClick={() => void onAction({
        type: 'discuss', topic: `Explain what happens in the “${data.title}” simulation with ${parameters.map(parameter => `${parameter.label.toLowerCase()} ${values[parameter.id]} ${parameter.unit}`).join(', ')}. ${readout}`,
      })}><Sparkles size={15} /> Discuss this result</button>}
    </>
  )
}

function Graph({ data, state, onPatch }: InteractiveProps<'graph'>) {
  const [preview, setPreview] = useState<number>()
  const position = preview ?? Math.max(0, Math.min(data.points.length - 1, Math.trunc(numeric(state.point))))
  const point = data.points[position]

  return (
    <>
      {data.description && <p className="lw-description">{data.description}</p>}
      <Plot points={data.points} xLabel={data.xLabel} yLabel={data.yLabel} selected={position} />
      <Slider label="Explore data points" unit="" value={position + 1} min={1} max={data.points.length}
        onChange={value => setPreview(value - 1)} onCommit={value => {
          if (preview === undefined) return
          onPatch({ type: 'set', values: { point: value - 1 } })
          setPreview(undefined)
        }} />
      <p className="lw-feedback lw-hint">{data.xLabel} · {displayNumber(point.x)} &nbsp; {data.yLabel} · {displayNumber(point.y)}</p>
    </>
  )
}

function ConceptMap({ data, state, onPatch, onAction }: InteractiveProps<'concept-map'>) {
  const selected = data.nodes.find(node => node.id === state.concept) ?? data.nodes[0]
  const linked = data.edges.filter(edge => edge.from === selected.id || edge.to === selected.id)
  const nodesById = new Map(data.nodes.map(node => [node.id, node]))
  const select = (id: string) => onPatch({ type: 'set', values: { concept: id } })

  return (
    <>
      <div className="lw-concept-map">
        <strong className="lw-concept-center">{selected.title}</strong>
        {linked.map((link, index) => {
          const incoming = link.to === selected.id
          const neighbor = nodesById.get(incoming ? link.from : link.to)
          if (!neighbor || neighbor.id === selected.id) return null
          return (
            <button type="button" key={`${neighbor.id}-${index}`} onClick={() => select(neighbor.id)}>
              {incoming ? <ArrowLeft size={15} /> : <ArrowRight size={15} />}{neighbor.title}
            </button>
          )
        })}
      </div>
      {selected.description && <p className="lw-description">{selected.description}</p>}
      {onAction && <button type="button" className="lw-secondary" onClick={() => void onAction({ type: 'study', topic: selected.title })}><BookOpen size={15} /> Study this concept</button>}
      <div className="lw-action-wrap" aria-label="All concepts">
        {data.nodes.map(node => (
          <button type="button" className="lw-secondary" key={node.id} aria-pressed={selected.id === node.id}
            onClick={() => select(node.id)}>{node.title}</button>
        ))}
      </div>
    </>
  )
}

function Sources({ data }: { data: ArtifactData<'sources'> }) {
  return (
    <ol className="lw-sources">
      {data.sources.map((source, index) => (
        <li key={`${index}-${source.url}`}>
          <a href={source.url} target="_blank" rel="noopener noreferrer">
            <span className="lw-source-index">{index + 1}</span>
            <span><strong>{source.title}</strong><small>{new URL(source.url).hostname}</small></span>
            <ExternalLink size={15} />
          </a>
          {source.description && <p>{source.description}</p>}
        </li>
      ))}
    </ol>
  )
}

function Material({ data, onAction }: { data: MaterialArtifact; onAction?: WorkspaceProps['onAction'] }) {
  const material = useRef<HTMLDivElement>(null)
  const studySelection = (type: 'study' | 'flashcards') => {
    const selection = window.getSelection()
    const excerpt = selection?.anchorNode && material.current?.contains(selection.anchorNode)
      ? selection.toString().trim().slice(0, 1500) : ''
    if (onAction) void onAction({
      type, topic: excerpt ? `From ${data.title}, use this excerpt:\n\n${excerpt}` : `Use the study material “${data.title}”.`,
    })
  }

  return (
    <>
      {data.subtitle && <p className="lw-caption">{data.subtitle}</p>}
      <div className="lw-material" ref={material}>{data.text || 'This material has no extracted text.'}</div>
      {onAction && (
        <div className="lw-action-wrap">
          <button type="button" className="lw-secondary" onClick={() => studySelection('study')}><BookOpen size={15} /> Study material</button>
          <button type="button" className="lw-secondary" onClick={() => studySelection('flashcards')}><Layers3 size={15} /> Make cards</button>
        </div>
      )}
    </>
  )
}

function Note({ data, state, onPatch, onAction }: {
  data: NoteArtifact
  state: Record<string, unknown>
  onPatch: WorkspaceProps['onPatch']
  onAction?: WorkspaceProps['onAction']
}) {
  const [draft, setDraft] = useState(textValue(state.text, data.text))
  const stored = textValue(state.text, data.text)

  return (
    <>
      <textarea className="lw-note-input" aria-label="Study note" rows={12} value={draft} maxLength={30_000}
        placeholder="Take notes here…" onChange={event => setDraft(event.target.value)} />
      <div className="lw-action-wrap">
        <button type="button" className="lw-primary" onClick={() => onPatch({ type: 'set', values: { text: draft } })} disabled={draft === stored}><Check size={16} /> Save note</button>
        <button type="button" className="lw-secondary" onClick={() => download('study-note.md', `# ${data.title}\n\n${draft}\n`)}><Download size={15} /> Export</button>
        {onAction && <button type="button" className="lw-secondary" disabled={!draft.trim()} onClick={() => void onAction({
          type: 'flashcards', topic: `Generate flashcards from this study note:\n\n${draft.slice(0, 8000)}`,
        })}><Layers3 size={15} /> Make cards</button>}
      </div>
    </>
  )
}
