'use client'

import {
  ArrowDown, ArrowUpRight, BookOpen, ChevronDown, ChevronRight, Clock3, Download, Ellipsis, FileText, Folder, History,
  Keyboard, Layers, LibraryBig, Menu, MessageCircle, NotebookPen, PanelLeft, PanelRight, Pencil, Plus, RotateCcw, Route, Settings2, Square, Target, X,
} from 'lucide-react'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { learnerMessageLimit, workspaceTitleLimit, type Mode, type ProviderSelection } from '../shared/protocol'
import { artifactRevision, type ArtifactEdit } from '../shared/artifact-edit'
import { flashcardOffer } from '../shared/flashcards'
import { requestsWalkthrough } from '../shared/study-intent'
import { defaultQuizOptions, type QuizOptions, type QuizSummary } from '../shared/quiz'
import { isStudyFile, studyFileFormat, studyFileTypes } from '../shared/uploads'
import { api, encodeFile, HttpResponseError, stopTurn, streamMessage, TurnResponseError, turnStatus, type Artifact, type Knowledge, type Material, type Message, type Note, type Project, type Review, type SentMessage, type Session, type SessionDetail, type Settings, type Workspace } from './api'
import { artifactStatePatch, ArtifactStateQueue, saveArtifactState, type ArtifactStateMutation } from './artifact-state'
import { Composer } from './Composer'
import { ReplyProgress, type ReplyPhase } from './ReplyProgress'
import { Dialog } from './Dialog'
import { adaptiveCheckPurpose, ArtifactCard, LearningWorkspace, roadmapCurrentStep, type WorkspaceAction, type WorkspaceArtifact } from './LearningWorkspace'
import { Library } from './Library'
import { KnowledgeEvidence } from './KnowledgeEvidence'
import { Preferences, type PreferencesTab } from './Preferences'
import { AccountForm } from './AccountForm'
import { ChatGPTApprovalDialog } from './ChatGPTApprovalDialog'
import { cardReviewSchedule, dueRetentionChecks, modeInfo, modeOrder, nextRetentionCheckTime, physicsExample, retentionCheckDue, starters, tones } from './study'
import { useMobileNavigation } from './useMobileNavigation'
import { useMobileWorkspace } from './useMobileWorkspace'
import { clearDraft, fingerprintRequest, forgetTurn, newRequestId, pendingTurns, readDraft, saveDraft, saveTurn, type ComposerDraft, type DraftEntry } from './retry-state'

type View = 'study' | 'library' | 'reviews' | 'history' | 'project'
type Modal = 'settings' | 'project' | 'manage-project' | 'session' | 'note' | 'knowledge' | 'activity' | 'branch' | 'plan-approval' | null
type BranchOperation = 'edit' | 'retry'
type NoteStudyMode = 'personal' | 'flashcards' | 'quiz'
type LessonReview = 'flashcards' | 'quiz'
type SessionActivity =
  | { type: 'lesson-review'; kind: LessonReview; messageId: string }
  | { type: 'quiz-next'; artifactId: string }
  | { type: 'quiz-answer'; artifactId: string; answer: string }
  | { type: 'flashcards'; message: Message }
const toArtifact = (item: Artifact): WorkspaceArtifact => ({ id: item.id, data: item.component, state: item.state })
const retentionPrompt = (concept: Knowledge) => `Check what I remember about ${concept.concept}.`
const lessonReviewPrompts = {
  flashcards: 'Create 3 flashcards about what you just taught me.',
  quiz: 'Give me a practice question based on what you just taught me.',
}

function savedQuiz(detail: SessionDetail) {
  const quizzes = detail.artifacts.filter(item => item.component.type === 'quiz' &&
    (detail.session.mode === 'quiz' || detail.session.mode === 'adaptive' && adaptiveCheckPurpose(item.state)))
  const ids = new Set(quizzes.map(item => item.messageId))
  const latest = detail.messages.findLast(item => ids.has(item.id))
  return latest && quizzes.find(item => item.messageId === latest.id)
}

function planLessonReview(detail: SessionDetail, planStart: number): { messageId: string; kind: LessonReview } | undefined {
  const latest = detail.messages.findLast(message => message.role === 'assistant')
  if (latest?.activity !== 'learning') return
  const userRequests = new Map(detail.messages.filter(message => message.role === 'user')
    .map(message => [message.createdAt, message.content]))
  const practiceReplies = new Set(detail.artifacts.filter(item => item.component.type === 'quiz' || item.component.type === 'flashcards')
    .map(item => item.messageId))
  const lessons = detail.messages.slice(planStart).filter((message, index, messages) => {
    if (message.role !== 'assistant' || message.activity !== 'learning' || practiceReplies.has(message.id)) return false
    const previous = messages[index - 1]
    const request = userRequests.get(message.createdAt) ?? (previous?.role === 'user' ? previous.content : '')
    return !requestsWalkthrough(request)
  })
  if (lessons.at(-1)?.id !== latest.id || lessons.length % 2 === 0) return
  return { messageId: latest.id, kind: lessons.length % 4 === 1 ? 'quiz' : 'flashcards' }
}

function BrandMark({ size = 18 }: { size?: number }) {
  return <span className="brand-mark" aria-hidden="true"><BookOpen size={size} strokeWidth={1.9} /><span /></span>
}

function reloadAfterSignIn() {
  window.location.reload()
}

function configuredSelection(data: Workspace): ProviderSelection | undefined {
  if (data.settings.provider) return data.settings.provider
  const available = data.providers.find(provider => provider.enabled && provider.funding === 'local') ?? data.providers.find(provider => provider.enabled)
  return available ? { id: available.id, model: available.defaultModel, ...(available.acceptsUserKey && { credentialSource: 'instance' }) } : undefined
}

function publicProvider(selection?: ProviderSelection) {
  if (!selection) return undefined
  const { apiKey: _key, ...provider } = selection
  return provider
}

function putSessionInUrl(id?: string) {
  const url = new URL(window.location.href)
  if (id) url.searchParams.set('session', id)
  else url.searchParams.delete('session')
  window.history.replaceState(window.history.state, '', url)
}

function mergeTurn(detail: SessionDetail, result: SentMessage): SessionDetail {
  const messages = new Map(detail.messages.map(item => [item.id, item]))
  for (const item of [result.userMessage, result.assistantMessage]) messages.set(item.id, item)
  const artifacts = new Map(detail.artifacts.map(item => [item.id, item]))
  for (const item of [...result.artifacts, result.answeredQuiz, result.continuedQuiz]) {
    if (item) artifacts.set(item.id, item)
  }
  return { ...detail, session: result.session, messages: [...messages.values()], artifacts: [...artifacts.values()] }
}

async function checkTurn(sessionId: string, requestId: string, isCurrent = () => true) {
  let state = await turnStatus(sessionId, requestId).catch(() => undefined)
  for (let step = 0; state?.status === 'in-progress' && step < 5 && isCurrent(); step++) {
    await new Promise(resolve => window.setTimeout(resolve, 700))
    if (isCurrent()) state = await turnStatus(sessionId, requestId).catch(() => undefined)
  }
  return state
}

export function App() {
  const [data, setData] = useState<Workspace>()
  const [reviewClock, setReviewClock] = useState(Date.now)
  const [view, setView] = useState<View>('study')
  const [projectId, setProjectId] = useState<string>()
  const [viewProjectId, setViewProjectId] = useState<string>()
  const [draftParentId, setDraftParentId] = useState<string>()
  const [temporaryDraft, setTemporaryDraft] = useState(false)
  const [teachingReviewConceptId, setTeachingReviewConceptId] = useState<string>()
  const [session, setSession] = useState<SessionDetail>()
  const [mode, setMode] = useState<Mode>('adaptive')
  const [quizOptions, setQuizOptions] = useState<QuizOptions>(defaultQuizOptions)
  const [value, setValue] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [linked, setLinked] = useState<Material[]>([])
  const [sourcesOnly, setSourcesOnly] = useState(false)
  const [consent, setConsent] = useState(false)
  const [search, setSearch] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [selection, setSelection] = useState<ProviderSelection>()
  const [selectedArtifact, setArtifact] = useState<WorkspaceArtifact & { cardIndex?: number }>()
  const [, setArtifactChanges] = useState(0)
  const [artifactQueue] = useState(() => new ArtifactStateQueue(saveArtifactState, confirmed => {
    if (confirmed) storeArtifact(confirmed)
    setArtifactChanges(changes => changes + 1)
  }))
  const [pane, setPane] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [sidebar, setSidebar] = useState(true)
  const [sidebarWidth, setSidebarWidth] = useState<number>()
  const [mobileMenu, setMobileMenu] = useState(false)
  const { mobile, drawerOpen, sidebarRef, openerRef, closeRef } = useMobileNavigation(mobileMenu, setMobileMenu)
  const [modal, setModal] = useState<Modal>(null)
  const { overlayOpen, paneRef, workspaceTriggerRef } = useMobileWorkspace(mobile, pane, drawerOpen || modal !== null, setPane, setExpanded)
  const [activityConsent, setActivityConsent] = useState<SessionActivity>()
  const [branch, setBranch] = useState<{ message: Message; operation: BranchOperation }>()
  const [tab, setTab] = useState<PreferencesTab>('study')
  const [note, setNote] = useState<Note>()
  const [selectedConcept, setSelectedConcept] = useState<Knowledge>()
  const [noteDraft, setNoteDraft] = useState<{ title: string; content: string }>()
  const [replyPhase, setReplyPhase] = useState<ReplyPhase>()
  const busy = replyPhase !== undefined
  const [dialogBusy, setDialogBusy] = useState(false)
  const [pending, setPending] = useState<{ content: string; mode: Mode }>()
  const [delta, setDelta] = useState('')
  const [reasoningSummary, setReasoningSummary] = useState('')
  const [recentReasoning, setRecentReasoning] = useState<{ messageId: string; text: string }>()
  const [issue, setIssue] = useState('')
  const [turnNotice, setTurnNotice] = useState('')
  const [dialogIssue, setDialogIssue] = useState('')
  const [deleteConfirmation, setDeleteConfirmation] = useState(false)
  const [loading, setLoading] = useState(true)
  const [guestAvailable, setGuestAvailable] = useState<boolean>()
  const [showJumpToLatest, setShowJumpToLatest] = useState(false)
  const loadingSession = useRef(0)
  const modeSaves = useRef(new Map<string, Promise<Mode>>())
  const sending = useRef<AbortController | null>(null)
  const sendingTurn = useRef<{ sessionId: string; requestId: string; stopping?: Promise<boolean> }>(null)
  const sessionCreation = useRef<string>(undefined)
  const uploadIds = useRef(new WeakMap<File, { sessionId?: string; id: string }>())
  const volatileTurns = useRef(new Map<string, string>())
  const threadScrollRef = useRef<HTMLDivElement>(null)
  const followThread = useRef(true)
  const primaryWorkspaceRef = useRef<HTMLDivElement>(null)
  const composerFocus = useRef<'stop' | 'editor'>(undefined)
  const settingsReturnFocus = useRef<HTMLElement | null>(null)
  const manageSessionRef = useRef<HTMLButtonElement>(null)
  const resizeStart = useRef<{ x: number; width: number }>(null)

  const savedArtifact = selectedArtifact && artifactQueue.displayed(selectedArtifact.id)
  let artifact: WorkspaceArtifact | undefined = savedArtifact ? toArtifact(savedArtifact) : selectedArtifact
  if (artifact && selectedArtifact?.cardIndex !== undefined) {
    const canOpenSelectedCard = artifactRevision(artifact.state) === artifactRevision(selectedArtifact.state)
    artifact = { ...artifact, state: { ...artifact.state, revealed: false, ...(canOpenSelectedCard && { index: selectedArtifact.cardIndex }) } }
  }
  const artifactIssue = artifact && artifactQueue.issue(artifact.id)
  const plan = session?.artifacts.find(item => item.component.type === 'roadmap' && item.state.adaptivePlan === true)
  const savedPlan = plan && (artifactQueue.displayed(plan.id) ?? plan)
  const currentPlanStep = savedPlan?.component.type === 'roadmap'
    ? savedPlan.component.steps[roadmapCurrentStep(savedPlan.component.steps, savedPlan.state.completed)]
    : undefined
  const planStart = session?.messages.findIndex(item => item.id === plan?.messageId) ?? -1
  const lessonReview = mode === 'adaptive' && session && planStart >= 0 && !session.session.archived
    ? planLessonReview(session, planStart) : undefined
  const scopedProjectId = view === 'project' ? viewProjectId
    : view === 'study' ? (session ? session.session.projectId ?? undefined : projectId) : undefined
  const project = data?.projects.find(item => item.id === scopedProjectId)
  const sourceMaterial = artifact?.data.type === 'material'
    ? data?.materials.find(item => item.id === artifact.id) ?? session?.materials.find(item => item.id === artifact.id)
    : undefined
  const sourceSession = data?.sessions.find(item => item.id === sourceMaterial?.sessionId)
  const archivedStudy = view === 'study' && Boolean(session?.session.archived)
  const sourceNeedsNewSession = archivedStudy || (view !== 'study' && Boolean(sourceSession?.archived))
  const provider = data?.providers.find(item => item.id === selection?.id)
  const concept = data?.knowledge.find(item => item.id === selectedConcept?.id) ?? selectedConcept
  const retentionConcept = data?.knowledge.find(item => item.id === teachingReviewConceptId)
  const unavailableChatGPTModel = selection?.id === 'chatgpt' && !provider?.models.includes(selection.model)
  const providerReady = Boolean(provider && !unavailableChatGPTModel && (provider.acceptsUserKey && selection?.credentialSource !== 'instance'
    ? selection?.apiKey : provider.enabled))
  const planModelCapabilities = providerReady && provider?.id === 'chatgpt' && selection
    ? provider.modelCapabilities?.[selection.model] ?? (selection.model === provider.defaultModel ? provider.capabilities : undefined)
    : undefined
  const planEfforts = planModelCapabilities?.reasoningEffort ? planModelCapabilities.reasoningEfforts : undefined
  const planEffort = selection?.reasoningEffort && planEfforts?.includes(selection.reasoningEffort)
    ? selection.reasoningEffort
    : undefined
  const dueRetention = dueRetentionChecks(data, reviewClock)
  const { due: dueCards, nextReviewAt } = cardReviewSchedule(data, reviewClock)
  const nextReview = Math.min(nextReviewAt, nextRetentionCheckTime(data, reviewClock))
  const dueCount = dueCards.length + dueRetention.length
  const current = modeInfo[mode]
  const currentSessionId = session?.session.id
  const hasReasoning = Boolean(reasoningSummary.trim())
  const draftAccountId = data?.user.id
  const composerDraft = useMemo<ComposerDraft>(() => ({
    value, materialIds: linked.slice(0, 10).map(item => item.id), unuploadedFiles: files.length, mode, quizOptions, sourcesOnly, search, searchQuery,
    projectId, parentSessionId: currentSessionId ? undefined : draftParentId, temporary: !currentSessionId && temporaryDraft,
    teachingReviewConceptId, provider: publicProvider(selection),
  }), [value, linked, files.length, mode, quizOptions, sourcesOnly, search, searchQuery, projectId, currentSessionId, draftParentId, temporaryDraft, teachingReviewConceptId, selection])

  useEffect(() => {
    if (!Number.isFinite(nextReview)) return
    const update = () => setReviewClock(Date.now())
    // Browser timers have a signed 32-bit limit. Longer waits get rescheduled when this timer fires.
    const delay = Math.min(2_147_483_647, Math.max(0, nextReview - Date.now()))
    const timer = window.setTimeout(update, delay)
    window.addEventListener('focus', update)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', update)
    }
  }, [nextReview, reviewClock])

  useEffect(() => {
    if (draftAccountId && !loading) saveDraft(draftAccountId, currentSessionId, composerDraft, currentSessionId ? undefined : sessionCreation.current)
  }, [draftAccountId, loading, currentSessionId, composerDraft])

  useEffect(() => {
    let active = true
    async function start() {
      try {
        const next = await api<Workspace>('/workspace?archived=true')
        if (!active) return
        setData(rememberArtifacts(next))
        setMode(next.settings.defaultMode)
        setSelection(configuredSelection(next))
        const urlId = new URLSearchParams(window.location.search).get('session')
        const newDraft = readDraft(next.user.id)
        const id = urlId ?? newDraft?.clientSessionId
        if (id && next.sessions.some(item => item.id === id)) {
          const response = await api<SessionDetail>(`/sessions/${id}`)
          if (!active) return
          const detail = rememberArtifacts(response)
          setSession(detail)
          setMode(detail.session.mode)
          setProjectId(detail.session.projectId ?? undefined)
          const quiz = savedQuiz(detail)
          if (quiz) { setArtifact(toArtifact(quiz)); setPane(true) }
          let saved = readDraft(next.user.id, id)
          if (!urlId && newDraft?.clientSessionId === id) {
            saved ??= saveDraft(next.user.id, id, { ...newDraft.draft, parentSessionId: undefined, temporary: false })
            clearDraft(next.user.id)
            putSessionInUrl(id)
          }
          restoreComposer(next.user.id, saved, [...next.materials, ...detail.materials], id)
          const request = loadingSession.current
          void recoverSessionTurns(next.user.id, id, () => active && request === loadingSession.current && !sending.current)
        } else {
          sessionCreation.current = newDraft?.clientSessionId
          restoreComposer(next.user.id, newDraft, next.materials)
        }
      } catch (error) {
        if (!active) return
        if (error instanceof HttpResponseError && error.status === 401) {
          setGuestAvailable(error.code === 'workspace_guest_available')
        } else {
          setIssue((error as Error).message)
        }
      } finally {
        if (active) setLoading(false)
      }
    }
    void start()
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (data) document.documentElement.dataset.theme = data.settings.appearance
  }, [data])

  function followLatest() {
    followThread.current = true
    setShowJumpToLatest(false)
    const thread = threadScrollRef.current
    if (thread) thread.scrollTop = thread.scrollHeight
  }

  const attachThread = useCallback((thread: HTMLDivElement | null) => {
    if (!thread) return
    threadScrollRef.current = thread
    const keepAtEnd = () => {
      if (followThread.current) thread.scrollTop = thread.scrollHeight
      else if (thread.scrollHeight - thread.clientHeight - thread.scrollTop <= 1) {
        followThread.current = true
        setShowJumpToLatest(false)
      }
    }
    keepAtEnd()
    const observer = new ResizeObserver(keepAtEnd)
    observer.observe(thread)
    if (thread.firstElementChild) observer.observe(thread.firstElementChild)
    return () => {
      observer.disconnect()
      threadScrollRef.current = null
    }
  }, [])

  useLayoutEffect(() => {
    const target = composerFocus.current
    if (!target || (target === 'stop') !== busy) return
    composerFocus.current = undefined
    const workspace = primaryWorkspaceRef.current
    if (!workspace || workspace.inert || document.activeElement !== document.body) return
    const control = target === 'stop'
      ? workspace.querySelector<HTMLElement>('.composer-stop')
      : mobile || !followThread.current
        ? threadScrollRef.current ?? workspace.querySelector<HTMLElement>('.mode-nav button.selected')
        : workspace.querySelector<HTMLElement>('.composer textarea')
    control?.focus({ preventScroll: true })
  }, [busy, mobile])

  const openHistoryShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!data || modal || sending.current || event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      openView('history')
    }
  })
  useEffect(() => {
    function shortcuts(event: KeyboardEvent) { openHistoryShortcut(event) }
    window.addEventListener('keydown', shortcuts)
    return () => window.removeEventListener('keydown', shortcuts)
  }, [])

  async function refresh() {
    const next = rememberArtifacts(await api<Workspace>('/workspace?archived=true'))
    setData(next)
    return next
  }

  function rememberArtifacts<T extends { artifacts: Artifact[] }>(detail: T): T {
    return { ...detail, artifacts: detail.artifacts.map(item => artifactQueue.observe(item)) }
  }

  function resetComposer() {
    setValue('')
    setTeachingReviewConceptId(undefined)
    setQuizOptions(defaultQuizOptions)
    setFiles([])
    setLinked([])
    setSourcesOnly(false)
    setConsent(false)
    setSearch(false)
    setSearchQuery('')
    setTurnNotice('')
  }

  function restoreComposer(accountId: string, saved: DraftEntry | undefined, materials: Material[], sessionId?: string) {
    resetComposer()
    if (!saved) return
    const { draft } = saved
    const available = new Map(materials.map(item => [item.id, item]))
    const attachmentIds = [...new Set([...draft.materialIds, ...(saved.pendingMaterialIds ?? [])])]
    const attachments = attachmentIds.flatMap(id => available.get(id) ?? [])
    setValue(draft.value)
    setTeachingReviewConceptId(draft.teachingReviewConceptId)
    setLinked(attachments)
    setSourcesOnly(draft.sourcesOnly)
    setSearch(draft.search)
    setSearchQuery(draft.searchQuery)
    setQuizOptions(draft.quizOptions)
    setMode(draft.mode)
    if (draft.provider) {
      const restored = draft.provider
      setSelection(previous => ({
        ...restored,
        apiKey: restored.credentialSource !== 'instance' && previous?.id === restored.id ? previous.apiKey : undefined,
      }))
    }
    if (!sessionId) {
      setProjectId(draft.projectId)
      setDraftParentId(draft.parentSessionId)
      setTemporaryDraft(draft.temporary)
    }
    const recoveredUploads = attachments.filter(item => !draft.materialIds.includes(item.id)).length
    if (saved.pendingMaterialIds?.some(id => available.has(id))) {
      saveDraft(accountId, sessionId, { ...draft, materialIds: attachments.slice(0, 10).map(item => item.id),
        unuploadedFiles: Math.max(0, draft.unuploadedFiles - recoveredUploads) }, undefined, saved.pendingMaterialIds.filter(id => !available.has(id)))
    }
    if (recoveredUploads < draft.unuploadedFiles || attachments.length < attachmentIds.length) {
      setIssue('Some attachments could not be restored. Reattach them before sending.')
    }
  }

  async function recoverSessionTurns(accountId: string, sessionId: string, isCurrent: () => boolean) {
    const turns = pendingTurns(accountId, sessionId)
    if (!turns.length) return
    const results = await Promise.all(turns.map(async turn => ({ turn, state: await checkTurn(sessionId, turn.id, isCurrent) })))
    if (!isCurrent()) return
    for (const { turn, state } of results) {
      if (state?.status === 'interrupted' && state.stopped) forgetTurn(accountId, sessionId, turn.id)
    }
    const completed = results.flatMap(({ turn, state }) => state?.status === 'completed' ? [{ turn, result: state.result }] : [])
    if (!completed.length) {
      const stillRunning = results.some(({ state }) => state?.status === 'in-progress')
      const interrupted = results.every(({ state }) => state?.status === 'interrupted')
      setTurnNotice(stillRunning ? 'Your reply is still being generated. Send the same request again to check for it.'
        : interrupted ? 'The previous reply was interrupted. You can retry it.'
          : 'The previous reply could not be confirmed. Retry the same request to recover it.')
      return
    }
    const response = await api<SessionDetail>(`/sessions/${sessionId}`).catch(() => undefined)
    if (!isCurrent()) return
    const latest = response && rememberArtifacts(response)
    for (const { turn } of completed) {
      forgetTurn(accountId, sessionId, turn.id)
      if (turn.draftRevision && clearDraft(accountId, sessionId, turn.draftRevision)) resetComposer()
    }
    for (const item of completed) item.result = rememberTurnArtifacts(item.result)
    if (latest) setSession(latest)
    else setSession(previous => previous?.session.id === sessionId ? completed.reduce((detail, { result }) => mergeTurn(detail, result), previous) : previous)
    const last = completed.at(-1)?.result
    const artifactResult = last?.answeredQuiz ?? last?.continuedQuiz ?? last?.artifacts.find(item => item.state.adaptivePlan !== true)
    if (artifactResult && window.matchMedia('(min-width: 841px)').matches) {
      setArtifact(toArtifact(latest?.artifacts.find(item => item.id === artifactResult.id) ?? artifactResult))
      setPane(true)
    }
    setTurnNotice('Recovered your saved reply.')
    void refresh().catch(() => undefined)
  }

  function newSession(scopedProject?: string, nextMode = data?.settings.defaultMode ?? 'adaptive', discardSavedDraft = true) {
    if (sending.current) return
    followLatest()
    loadingSession.current++
    setSession(undefined)
    setView('study')
    setMode(nextMode)
    setProjectId(scopedProject)
    setDraftParentId(undefined)
    setTemporaryDraft(false)
    setMobileMenu(false)
    setIssue('')
    setArtifact(undefined)
    setPane(false)
    setExpanded(false)
    resetComposer()
    sessionCreation.current = undefined
    if (data && discardSavedDraft) clearDraft(data.user.id)
    putSessionInUrl()
  }

  function startRetentionCheck(target: Knowledge) {
    if (sending.current || !data?.settings.memoryEnabled || !retentionCheckDue(target)) return
    newSession(target.projectId ?? undefined, 'adaptive')
    setTeachingReviewConceptId(target.id)
    setValue(retentionPrompt(target))
    setModal(null)
  }

  function cancelRetentionCheck() {
    setTeachingReviewConceptId(undefined)
    if (retentionConcept && value === retentionPrompt(retentionConcept)) setValue('')
    setIssue('')
  }

  async function openSession(id: string) {
    if (sending.current) return false
    const request = ++loadingSession.current
    try {
      await modeSaves.current.get(id)
      const response = await api<SessionDetail>(`/sessions/${id}`)
      if (request !== loadingSession.current || sending.current) return false
      followLatest()
      const detail = rememberArtifacts(response)
      setSession(detail)
      setMode(detail.session.mode)
      setProjectId(detail.session.projectId ?? undefined)
      setView('study')
      setMobileMenu(false)
      const quiz = savedQuiz(detail)
      setArtifact(quiz ? toArtifact(quiz) : undefined)
      setPane(Boolean(quiz))
      setExpanded(false)
      setIssue('')
      if (data) restoreComposer(data.user.id, readDraft(data.user.id, id), [...data.materials, ...detail.materials], id)
      else resetComposer()
      putSessionInUrl(id)
      if (data) void recoverSessionTurns(data.user.id, id, () => request === loadingSession.current && !sending.current)
      return detail
    } catch (error) {
      if (request === loadingSession.current) setIssue((error as Error).message)
      return false
    }
  }

  function openView(next: View, id?: string) {
    if (sending.current) return
    followLatest()
    loadingSession.current++
    setView(next)
    if (next === 'project') setViewProjectId(id)
    setMobileMenu(false)
    setIssue('')
    setPane(false)
    setExpanded(false)
    setArtifact(undefined)
  }

  async function switchMode(next: Mode) {
    if (sending.current || mode === next) return
    if (next !== 'adaptive' && teachingReviewConceptId) cancelRetentionCheck()
    setIssue('')
    setMode(next)
    if (!session || view !== 'study') return
    const id = session.session.id
    const request = loadingSession.current
    const previousSave = modeSaves.current.get(id) ?? Promise.resolve(session.session.mode)
    const save = previousSave.then(async confirmed => {
      try {
        const updated = await api<Session>(`/sessions/${id}`, 'PATCH', { mode: next })
        const applyMode = (item: Session) => item.id === id ? {
          ...item, mode: updated.mode, updatedAt: item.updatedAt > updated.updatedAt ? item.updatedAt : updated.updatedAt,
        } : item
        setSession(previous => previous?.session.id === id ? { ...previous, session: applyMode(previous.session) } : previous)
        setData(previous => previous ? { ...previous, sessions: previous.sessions.map(applyMode) } : previous)
        return updated.mode
      } catch (error) {
        if (modeSaves.current.get(id) === save && loadingSession.current === request) {
          setMode(confirmed)
          setIssue((error as Error).message)
        }
        return confirmed
      }
    })
    modeSaves.current.set(id, save)
    await save
    if (modeSaves.current.get(id) === save) modeSaves.current.delete(id)
  }

  function materialUploadId(file: File, sessionId?: string) {
    let attempt = uploadIds.current.get(file)
    if (!attempt || attempt.sessionId !== sessionId) {
      attempt = { id: newRequestId(), sessionId }
      uploadIds.current.set(file, attempt)
    }
    return attempt.id
  }

  async function uploadFile(file: File, activeSession?: Session, signal?: AbortSignal) {
    const format = studyFileFormat(file.name, file.type)
    if (!format || !isStudyFile(file)) throw new Error(`Choose ${studyFileTypes} up to 5 MB.`)
    const scopedProject = activeSession ? activeSession.projectId : scopedProjectId
    return api<Material>('/materials', 'POST', {
      name: file.name, mimeType: format.mimeType, clientMaterialId: materialUploadId(file, activeSession?.id),
      base64: await encodeFile(file),
      ...(activeSession ? { sessionId: activeSession.id } : {}),
      ...(scopedProject ? { projectId: scopedProject } : {}),
    }, signal)
  }

  function checkPlanApproval() {
    if (provider?.id !== 'chatgpt' || provider.chatgptApproval?.granted) return true
    if (provider.chatgptApproval) showModal('plan-approval')
    else showSettings('provider')
    return false
  }

  function stopResponse() {
    const controller = sending.current
    if (!controller || controller.signal.aborted) return
    if (document.activeElement?.matches('.composer-stop:focus-visible')) composerFocus.current = 'editor'
    setReplyPhase('stopping')
    const active = sendingTurn.current
    if (active && !active.stopping) {
      active.stopping = stopTurn(active.sessionId, active.requestId).then(() => true).catch(() => false)
    }
    controller.abort()
    if (!active) setTurnNotice('Stopped before requesting a reply. Your draft is ready to send.')
  }

  async function send(customContent?: string, activity?: { detail: SessionDetail; action: SessionActivity; consent: boolean }) {
    if (sending.current || !data || loading) return
    if (activity?.detail.session.archived ?? session?.session.archived) {
      setIssue('Restore this session to continue studying.')
      return
    }
    const entered = typeof customContent === 'string' ? customContent : value
    const content = entered.trim() ? entered : files.length || linked.length ? 'Help me study from the attached materials.' : ''
    if (!content) return
    if (!activity && files.length + linked.length > 10) {
      setIssue('Choose up to ten study materials for this message.')
      return
    }
    if (!activity && teachingReviewConceptId && !data.settings.memoryEnabled) {
      setIssue('Enable learning memory in Settings to run this retention check.')
      return
    }
    if (!providerReady || !selection || !provider) {
      setIssue('Choose a configured model before starting a conversation.')
      showSettings('provider')
      return
    }
    if (!checkPlanApproval()) return
    const permitted = activity ? activity.consent : consent
    if (provider.id !== 'chatgpt' && provider.funding !== 'local' && !permitted) return
    const planConnection = provider.id === 'chatgpt' && provider.chatgptApproval
      ? { chatgptConnectionId: provider.chatgptApproval.connectionId }
      : {}
    const requestProvider = provider.id === 'chatgpt' ? { ...selection, reasoningEffort: planEffort } : selection
    const accountId = data.user.id

    followLatest()
    if (document.activeElement?.matches('.composer :focus-visible')) composerFocus.current = 'stop'
    const controller = new AbortController()
    sending.current = controller
    loadingSession.current++
    const action = activity?.action
    const activityMode = action?.type === 'lesson-review' ? action.kind
      : action?.type === 'flashcards' ? 'flashcards' : action ? 'quiz' : undefined
    setReplyPhase('preparing')
    setIssue('')
    setTurnNotice('')
    setPending({ content, mode: activityMode ?? mode })
    setDelta('')
    setReasoningSummary('')
    let active = activity?.detail ?? session
    const materialIds = activity ? [] : linked.map(item => item.id)
    try {
      if (!active) {
        const clientSessionId = sessionCreation.current ?? newRequestId()
        sessionCreation.current = clientSessionId
        saveDraft(accountId, undefined, composerDraft, clientSessionId)
        const created = await api<Session>('/sessions', 'POST', {
          clientSessionId, title: content.replace(/\s+/g, ' ').slice(0, 78), mode, temporary: temporaryDraft,
          ...(projectId ? { projectId } : {}), ...(draftParentId ? { parentSessionId: draftParentId } : {}),
        }, controller.signal)
        active = { session: created, messages: [], artifacts: [], materials: [], notes: [] }
        saveDraft(accountId, created.id, { ...composerDraft, parentSessionId: undefined, temporary: false })
        clearDraft(accountId)
        sessionCreation.current = undefined
        setSession(active)
        putSessionInUrl(created.id)
      }
      const activeId = active.session.id
      await modeSaves.current.get(activeId)
      if (plan?.sessionId === activeId && savedPlan?.state.completed !== plan.state.completed) {
        await artifactQueue.finish(plan.id)
      }
      let submittedDraft = { ...composerDraft, parentSessionId: undefined, temporary: false }
      const filesToUpload = activity ? [] : files
      if (controller.signal.aborted) return
      if (filesToUpload.length) setReplyPhase('uploading')
      for (const file of filesToUpload) {
        if (controller.signal.aborted) return
        const uploadId = materialUploadId(file, activeId)
        const pending = [...new Set([...(readDraft(accountId, activeId)?.pendingMaterialIds ?? []), uploadId])].slice(-10)
        saveDraft(accountId, activeId, submittedDraft, undefined, pending)
        const material = await uploadFile(file, active.session, controller.signal)
        if (!materialIds.includes(material.id)) materialIds.push(material.id)
        submittedDraft = { ...submittedDraft, materialIds: [...materialIds], unuploadedFiles: submittedDraft.unuploadedFiles - 1 }
        saveDraft(accountId, activeId, submittedDraft, undefined, pending.filter(id => id !== uploadId))
        setLinked(previous => previous.some(item => item.id === material.id) ? previous : [...previous, material])
        setFiles(previous => previous.filter(item => item !== file))
        setSession(previous => previous && !previous.materials.some(item => item.id === material.id)
          ? { ...previous, materials: [...previous.materials, material] } : previous)
      }
      if (controller.signal.aborted) return
      const payload = activity ? {
        content, provider: requestProvider, consent: permitted, ...planConnection,
        ...(activity.action.type === 'quiz-next' ? { continueQuizId: activity.action.artifactId } : {}),
        ...(activity.action.type === 'quiz-answer' ? { answerQuizId: activity.action.artifactId } : {}),
        ...(activity.action.type === 'lesson-review' ? { mode: 'adaptive' } : {}),
      } : {
        content, mode, provider: requestProvider, search, searchQuery: search ? searchQuery : undefined, consent: permitted, materialIds, ...planConnection,
        sourceMode: sourcesOnly ? 'materials' : 'mixed',
        ...(teachingReviewConceptId ? { teachingReviewConceptId } : {}),
        ...(mode === 'quiz' && (quizOptions.length !== null || quizOptions.questionType !== 'adaptive' || quizOptions.difficulty !== 'adaptive') ? { quizOptions } : {}),
      }
      const { consent: _permission, ...publicPayload } = payload
      const identity = { ...publicPayload, provider: publicProvider(requestProvider),
        sourceMessageId: action?.type === 'flashcards' ? action.message.id
          : action?.type === 'lesson-review' ? action.messageId : undefined }
      const fingerprint = await fingerprintRequest(identity)
      if (controller.signal.aborted) return
      const volatileKey = `${accountId}:${activeId}:${fingerprint ?? JSON.stringify(identity)}`
      const existing = fingerprint && pendingTurns(accountId, activeId).find(item => item.fingerprint === fingerprint)
      const requestId = (existing || undefined)?.id ?? volatileTurns.current.get(volatileKey) ?? newRequestId()
      volatileTurns.current.set(volatileKey, requestId)
      const draftRevision = activity ? undefined : saveDraft(accountId, activeId, submittedDraft)?.revision
      if (fingerprint) saveTurn(accountId, activeId, { id: requestId, fingerprint, draftRevision })
      const run: NonNullable<typeof sendingTurn.current> = { sessionId: activeId, requestId }
      sendingTurn.current = run
      setReplyPhase('waiting')

      let result: SentMessage
      let recovered = false
      let latestSummary = ''
      try {
        result = await streamMessage(activeId, { ...payload, requestId }, text => setDelta(previous => previous + text), controller.signal, text => {
          latestSummary = text
          setReasoningSummary(text)
        })
      } catch (error) {
        if (error instanceof HttpResponseError && error.code === 'context_too_large') {
          forgetTurn(accountId, activeId, requestId)
          volatileTurns.current.delete(volatileKey)
          throw error
        }
        if (!controller.signal.aborted) setReplyPhase('recovering')
        let stopped = await run.stopping
        let status = await checkTurn(activeId, requestId)
        if (run.stopping && stopped === undefined) {
          stopped = await run.stopping
          status = await checkTurn(activeId, requestId)
        }
        if (status?.status === 'completed') {
          result = status.result
          recovered = true
        } else if ((status?.status === 'interrupted' && status.stopped) || (stopped && status)) {
          forgetTurn(accountId, activeId, requestId)
          volatileTurns.current.delete(volatileKey)
          setTurnNotice(activity ? 'Stopped the activity.' : 'Stopped the reply. Your draft is ready to send.')
          return
        } else if (status?.status === 'in-progress' || !status && !(error instanceof TurnResponseError || error instanceof HttpResponseError && error.status < 500)) {
          const message = status ? 'Your reply is still being generated. Retry the same request to check for it.'
            : 'The reply could not be confirmed. Retry the same request to recover it.'
          if (controller.signal.aborted) { setTurnNotice(message); return }
          throw new Error(message)
        } else {
          throw error
        }
      }
      forgetTurn(accountId, activeId, requestId)
      volatileTurns.current.delete(volatileKey)
      result = rememberTurnArtifacts(result)
      if (latestSummary.trim()) setRecentReasoning({ messageId: result.assistantMessage.id, text: latestSummary })
      const currentDetail = active
      setSession(previous => mergeTurn(previous?.session.id === activeId ? previous : currentDetail, result))
      const next = result.answeredQuiz ? undefined : activityMode
        ? result.artifacts.find(item => item.component.type === activityMode)
        : result.artifacts.find(item => item.state.adaptivePlan !== true)
      if (next) { setArtifact(toArtifact(next)); if (activity || window.matchMedia('(min-width: 841px)').matches) setPane(true) }
      if (!activity) {
        clearDraft(accountId, activeId, draftRevision)
        setValue('')
        setTeachingReviewConceptId(undefined)
        setFiles([])
        setLinked([])
        setSearchQuery('')
        if (mode === 'quiz') setQuizOptions(defaultQuizOptions)
      }
      setTurnNotice(result.notice ?? (recovered ? 'Recovered your saved reply.' : ''))
      void refresh().catch(() => undefined)
    } catch (error) {
      if (!activity && !controller.signal.aborted) {
        if (error instanceof TypeError && !active) setIssue('Could not confirm your new session. Send again to recover it with this draft.')
        else if (error instanceof TypeError && !sendingTurn.current) setIssue('Could not confirm the attachment upload. Send again to recover it with this draft.')
        else setIssue((error as Error).message)
      }
      if (active) {
        const reloaded = await api<SessionDetail>(`/sessions/${active.session.id}`).catch(() => undefined)
        if (reloaded) {
          setSession(rememberArtifacts(reloaded))
          if (!activity) {
            const id = reloaded.session.id
            const saved = readDraft(accountId, id)
            const pending = saved?.pendingMaterialIds ?? []
            const restored = reloaded.materials.filter(item => pending.includes(item.id))
            if (saved && restored.length) {
              const ids = new Set(restored.map(item => item.id))
              setLinked(previous => [...previous, ...restored.filter(item => !previous.some(existing => existing.id === item.id))])
              setFiles(previous => previous.filter(file => !ids.has(uploadIds.current.get(file)?.id ?? '')))
              saveDraft(accountId, id, { ...saved.draft, materialIds: [...new Set([...saved.draft.materialIds, ...ids])].slice(0, 10),
                unuploadedFiles: Math.max(0, saved.draft.unuploadedFiles - restored.length) }, undefined, pending.filter(id => !ids.has(id)))
            }
          }
        }
        void refresh().catch(() => undefined)
      }
      if (activity && !controller.signal.aborted) throw error
    } finally {
      sendingTurn.current = null
      sending.current = null
      if (document.activeElement?.matches('.composer-stop:focus-visible')) composerFocus.current = 'editor'
      setReplyPhase(undefined)
      setPending(undefined)
      setDelta('')
      setReasoningSummary('')
      if (!activity) setConsent(false)
    }
  }

  function storeArtifact(next: Artifact) {
    const update = (item: Artifact) => item.id === next.id && item.stateVersion < next.stateVersion ? next : item
    setSession(previous => previous ? { ...previous, artifacts: previous.artifacts.map(update) } : previous)
    setData(previous => previous ? { ...previous, artifacts: previous.artifacts.map(update) } : previous)
  }

  function replaceArtifact(next: Artifact) {
    const confirmed = artifactQueue.observe(next)
    storeArtifact(confirmed)
    setArtifactChanges(changes => changes + 1)
    return confirmed
  }

  function rememberTurnArtifacts(result: SentMessage): SentMessage {
    return {
      ...rememberArtifacts(result),
      answeredQuiz: result.answeredQuiz && replaceArtifact(result.answeredQuiz),
      continuedQuiz: result.continuedQuiz && replaceArtifact(result.continuedQuiz),
    }
  }

  function patchArtifact(mutation: ArtifactStateMutation) {
    if (!artifact) return
    if (!savedArtifact) {
      setArtifact(previous => previous?.id === artifact.id ? { ...previous, state: {
        ...previous.state, ...artifactStatePatch(previous.state ?? {}, mutation),
      } } : previous)
      return
    }
    setArtifact(previous => previous?.id === artifact.id && previous.cardIndex !== undefined ? { ...previous, cardIndex: undefined } : previous)
    artifactQueue.enqueue(artifact.id, artifactRevision(artifact.state), mutation)
  }

  async function editArtifact(edit: ArtifactEdit) {
    if (!artifact) return
    await artifactQueue.finish(artifact.id)
    const updated = await api<Artifact>(`/artifacts/${artifact.id}/content`, 'PATCH', edit)
    replaceArtifact(updated)
    void refresh().catch(() => undefined)
  }

  function openArtifact(item: Artifact, cardIndex?: number) {
    setArtifact({ ...toArtifact(artifactQueue.observe(item)), cardIndex })
    setPane(true)
  }

  function openExample() {
    setArtifact(physicsExample)
    setPane(true)
  }

  async function runActivity(action: SessionActivity, approved = false) {
    if (sending.current) return
    if (!providerReady || !provider) {
      showSettings('provider')
      return
    }
    if (!checkPlanApproval()) return
    if (provider.id !== 'chatgpt' && provider.funding !== 'local' && !approved) {
      setActivityConsent(action)
      showModal('activity')
      return
    }
    let detail = session
    if ('artifactId' in action) {
      const quiz = detail?.artifacts.find(item => item.id === action.artifactId)
        ?? data?.artifacts.find(item => item.id === action.artifactId)
      if (!quiz) throw new Error('Open the original quiz session to continue.')
      if (detail?.session.id !== quiz.sessionId) {
        const request = ++loadingSession.current
        await modeSaves.current.get(quiz.sessionId)
        const response = await api<SessionDetail>(`/sessions/${quiz.sessionId}`)
        if (request !== loadingSession.current || sending.current) return
        detail = rememberArtifacts(response)
        setSession(detail)
        setMode(detail.session.mode)
        setProjectId(detail.session.projectId ?? undefined)
        if (data) restoreComposer(data.user.id, readDraft(data.user.id, detail.session.id), [...data.materials, ...detail.materials], detail.session.id)
        putSessionInUrl(detail.session.id)
      }
    }
    if (!detail) return
    setView('study')
    const content = action.type === 'quiz-next' ? 'Next question' : action.type === 'quiz-answer' ? action.answer
      : action.type === 'lesson-review' ? lessonReviewPrompts[action.kind]
      : `Create flashcards to review the key concepts in this earlier tutor reply: ${JSON.stringify(action.message.content.slice(0, 1800))}`
    await send(content, { detail, action, consent: approved })
  }

  async function onArtifactAction(action: WorkspaceAction) {
    if (!artifact) return
    setIssue('')
    if (action.type === 'quiz-next' || action.type === 'quiz-interaction' || action.type === 'review') {
      await artifactQueue.finish(artifact.id)
    }
    if (action.type === 'quiz-next') {
      const nextId = artifact.state?.nextQuizId
      if (typeof nextId === 'string') {
        const next = session?.artifacts.find(item => item.id === nextId) ?? (await refresh()).artifacts.find(item => item.id === nextId)
        if (next) { openArtifact(next); return }
      }
      await runActivity({ type: 'quiz-next', artifactId: artifact.id })
      return
    }
    if (action.type === 'quiz-interaction' && typeof action.answer === 'string') {
      await runActivity({ type: 'quiz-answer', artifactId: artifact.id, answer: action.answer })
      return
    }
    try {
      if (action.type === 'review') {
        const review = await api<Review>(`/artifacts/${artifact.id}/review`, 'POST', {
          cardIndex: action.cardIndex, rating: action.rating, revision: artifactRevision(artifact.state),
        })
        const next = await refresh()
        const fresh = next.artifacts.find(item => item.id === artifact.id)
        if (fresh) replaceArtifact(fresh)
        else setData(previous => previous ? { ...previous, reviews: [...previous.reviews.filter(item => item.artifactId !== review.artifactId || item.cardIndex !== review.cardIndex), review] } : previous)
        return
      }
      if (action.type === 'quiz-interaction') {
        const { artifact: next } = await api<{ artifact: Artifact }>(`/artifacts/${artifact.id}/quiz`, 'POST', { action: action.action, answer: action.answer })
        replaceArtifact(next)
        await refresh()
        return
      }
      if (sending.current) return
      const chosenMode: Mode = action.type === 'study' || action.type === 'discuss' ? 'personal' : action.type
      if (plan?.id === artifact.id && view === 'study' && !archivedStudy && action.type !== 'discuss') {
        const prompt = action.type === 'flashcards' ? `Create 3 flashcards about ${action.topic}.`
          : action.type === 'quiz' ? `Quiz me on ${action.topic}.` : `Teach me ${action.topic}.`
        if (mobile) { setPane(false); setExpanded(false) }
        if (value.trim() && value !== prompt) {
          setTurnNotice('Your draft is still in the message box. Clear it before starting a different step.')
          return
        }
        setTurnNotice('')
        pickStarter(prompt)
        await switchMode(chosenMode)
        followLatest()
        return
      }
      const prompt = action.type === 'discuss' ? action.topic : `Help me study this topic: ${action.topic}`
      const saved = data?.artifacts.find(item => item.id === artifact.id)
      if (action.type === 'discuss' && view === 'study' && !archivedStudy) {
        setValue(prompt)
        return
      }
      const parentId = saved?.sessionId ?? session?.session.id
      const parent = data?.sessions.find(item => item.id === parentId)
      const scopedProject = parent ? parent.projectId : scopedProjectId
      const created = await api<Session>('/sessions', 'POST', {
        title: artifact.data.title, mode: chosenMode, ...(parentId ? { parentSessionId: parentId } : {}), ...(scopedProject ? { projectId: scopedProject } : {}),
      })
      setSession({ session: created, messages: [], artifacts: [], materials: [], notes: [] })
      setMode(chosenMode)
      setProjectId(scopedProject ?? undefined)
      setView('study')
      setExpanded(false)
      resetComposer()
      setValue(prompt)
      putSessionInUrl(created.id)
      await refresh()
    } catch (error) {
      setIssue((error as Error).message)
      throw error
    }
  }

  async function showMaterial(material: Material) {
    setIssue('')
    try {
      const full = await api<Material>(`/materials/${material.id}`)
      setArtifact({ id: full.id, data: { type: 'material', title: full.name, text: full.content ?? '',
        subtitle: full.mimeType.startsWith('image/') ? 'Text recognized from image' : 'Extracted study text' } })
      setPane(true)
    } catch (error) { setIssue((error as Error).message) }
  }

  async function addLibraryFiles(selected: File[]) {
    setIssue('')
    try {
      for (const file of selected.slice(0, 10)) await uploadFile(file)
    } catch (error) { setIssue((error as Error).message) }
    finally { await refresh().catch(() => undefined) }
  }

  async function importDeck(file: File) {
    setIssue('')
    try {
      if (file.size > 256 * 1024) throw new Error('Choose a TSV flashcard file up to 256 KB.')
      const result = await api<{ session: Session; artifact: Artifact }>('/decks/import', 'POST', {
        title: file.name.replace(/\.tsv$/i, '').slice(0, 100), text: await file.text(), ...(view === 'project' && viewProjectId ? { projectId: viewProjectId } : {}),
      })
      await refresh()
      if (await openSession(result.session.id)) openArtifact(result.artifact)
    } catch (error) { setIssue((error as Error).message) }
  }

  function showModal(next: Modal) {
    setDialogIssue('')
    setDeleteConfirmation(false)
    setModal(next)
    setMobileMenu(false)
  }
  function showSettings(next: PreferencesTab) {
    settingsReturnFocus.current = drawerOpen ? openerRef.current : null
    setTab(next)
    showModal('settings')
  }
  function updateSettings(settings: Settings) { setData(previous => previous ? { ...previous, settings } : previous) }
  function showNote(next?: Note | NoteDraft) {
    setNote(next && 'id' in next ? next : undefined)
    setNoteDraft(next ? { title: next.title, content: next.content } : undefined)
    showModal('note')
  }

  function studyFromNote(saved: Note, studyMode: NoteStudyMode) {
    const request = studyMode === 'flashcards' ? 'Create flashcards from this note.'
      : studyMode === 'quiz' ? 'Give me a multiple-choice quiz question from this note.'
      : 'Teach me the main ideas in this note, using its details as the source.'
    newSession(saved.projectId ?? undefined, studyMode)
    setDraftParentId(saved.sessionId ?? undefined)
    setValue(`${request}\n\n# ${saved.title}\n${saved.content.slice(0, 10_000)}`)
    setModal(null)
  }

  function submitNote(form: HTMLFormElement | null, studyMode?: NoteStudyMode) {
    if (dialogBusy || !form?.reportValidity()) return
    const fields = new FormData(form)
    const title = String(fields.get('title') ?? '').trim()
    const content = String(fields.get('content') ?? '')
    if (studyMode && (sending.current || !content.trim())) {
      setDialogIssue(sending.current ? 'Wait for the current reply before starting another session.' : 'Add some note text before studying.')
      return
    }
    void dialogTask(async () => {
      const saved = studyMode && note && note.title === title && note.content === content
        ? note : await api<Note>(note ? `/notes/${note.id}` : '/notes', note ? 'PATCH' : 'POST', {
          title, content,
          ...(!note && view === 'study' && session ? { sessionId: session.session.id } : {}),
          ...(!note && scopedProjectId ? { projectId: scopedProjectId } : {}),
        })
      if (saved !== note) await refresh()
      if (studyMode) studyFromNote(saved, studyMode)
      else setModal(null)
    })
  }

  function exportNote(button: HTMLButtonElement) {
    const form = button.form
    if (!form) return
    const fields = new FormData(form)
    const title = String(fields.get('title') || 'Study note').trim()
    const filename = title.replace(/[^\p{L}\p{N} _-]/gu, '').slice(0, 80) || 'study-note'
    const url = URL.createObjectURL(new Blob([`# ${title}\n\n${fields.get('content') || ''}\n`], { type: 'text/markdown;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `${filename}.md`
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  async function dialogTask(task: () => Promise<void>) {
    setDialogIssue('')
    setDialogBusy(true)
    try { await task() }
    catch (error) { setDialogIssue((error as Error).message) }
    finally { setDialogBusy(false) }
  }

  async function authChanged() {
    let next: Workspace
    try {
      next = await api<Workspace>('/workspace?archived=true')
    } catch (error) {
      if (!(error instanceof HttpResponseError) || error.status !== 401) throw error
      setRecentReasoning(undefined)
      artifactQueue.clear()
      newSession(undefined, 'adaptive', false)
      setData(undefined)
      setSelection(undefined)
      setModal(null)
      setGuestAvailable(error.code === 'workspace_guest_available')
      return
    }
    if (data?.user.id === next.user.id) { setData(rememberArtifacts(next)); return }
    setRecentReasoning(undefined)
    artifactQueue.clear()
    newSession(undefined, next.settings.defaultMode, false)
    setData(rememberArtifacts(next))
    setSelection(configuredSelection(next))
    const draft = readDraft(next.user.id)
    sessionCreation.current = draft?.clientSessionId
    restoreComposer(next.user.id, draft, next.materials)
  }

  function pickStarter(prompt: string) {
    setValue(prompt)
    setIssue('')
    document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus()
  }

  async function useMaterial() {
    if (sending.current || !sourceMaterial) return
    const material = sourceMaterial
    const resumeExisting = material.sessionId === session?.session.id
    if (sourceNeedsNewSession) {
      newSession(material.projectId ?? undefined)
    } else if (view !== 'study') {
      if (resumeExisting) openView('study')
      else if (material.sessionId) {
        const loaded = await openSession(material.sessionId)
        if (!loaded) return
        if (loaded.session.archived) newSession(material.projectId ?? undefined)
      } else newSession(material.projectId ?? undefined)
    }
    setLinked(previous => previous.some(item => item.id === material.id) ? previous : [...previous, material])
    setValue(previous => previous || `Help me study ${material.name}.`)
    setSourcesOnly(true)
    setSearch(false)
    setPane(false)
  }

  if (guestAvailable !== undefined) return <main className="welcome-scroll">
    <div className="welcome sign-in-page">
      <section className="open-page" aria-labelledby="sign-in-heading">
        <h1 id="sign-in-heading" className="open-page-title">Sign in to Study AI</h1>
      </section>
      <AccountForm allowGuest={guestAvailable} allowChatGPT onIdentity={reloadAfterSignIn} />
    </div>
  </main>

  const visibleTitle = view === 'study' ? session?.session.title ?? 'New session' : view === 'project' ? project?.title ?? 'Project' : { library: 'Study library', reviews: 'Revision queue', history: 'Session history' }[view]
  const showThread = view === 'study' && Boolean(session?.messages.length || pending || archivedStudy)
  const sidebarLinks = [
    { id: 'study' as const, label: 'Study workspace', icon: BookOpen },
    { id: 'library' as const, label: 'Study library', icon: LibraryBig },
    { id: 'reviews' as const, label: 'Revision queue', icon: Clock3 },
    { id: 'history' as const, label: 'Session history', icon: History },
  ]

  const composer = archivedStudy ? <div className="composer-block">
    <div className="notice" role="status">Restore this session to continue studying.
      <button type="button" className="button small" onClick={() => showModal('session')}>Session settings</button>
    </div>
  </div> : <Composer
    value={value} setValue={setValue} placeholder={showThread ? 'Continue with your tutor…' : current.placeholder}
    onDictate={text => setValue(previous => {
      const separator = previous && !/\s$/u.test(previous) ? ' ' : ''
      return (previous + separator + text).slice(0, learnerMessageLimit)
    })}
    files={files} setFiles={setFiles} linkedMaterials={linked} removeLinked={id => setLinked(previous => previous.filter(item => item.id !== id))}
    onSend={() => void send()} onStop={stopResponse} onProvider={() => showSettings('provider')}
    onReviewPlanApproval={() => { checkPlanApproval() }}
    provider={provider} model={selection?.model} ready={providerReady} loading={loading} busy={busy} stopping={replyPhase === 'stopping'} search={search}
    unavailableChatGPTModel={unavailableChatGPTModel}
    planEffort={planEfforts?.length ? {
      options: planEfforts, defaultEffort: planModelCapabilities?.defaultReasoningEffort, value: planEffort,
      onChange: reasoningEffort => setSelection(previous => previous && { ...previous, reasoningEffort }),
    } : undefined}
    searchAvailable={Boolean(data?.searchAvailable)} onSearch={next => { setSearch(next); if (next) setSourcesOnly(false) }}
    searchQuery={searchQuery} onSearchQuery={setSearchQuery}
    quizOptions={mode === 'quiz' ? quizOptions : undefined} onQuizOptions={setQuizOptions}
    retentionCheck={teachingReviewConceptId ? { concept: retentionConcept?.concept, cancel: cancelRetentionCheck } : undefined}
    consent={consent} onConsent={setConsent} sourcesOnly={sourcesOnly} onSourcesOnly={next => { setSourcesOnly(next); if (next) setSearch(false) }} />

  return (
    <div className={`app-shell ${sidebar ? '' : 'sidebar-collapsed'} ${drawerOpen ? 'mobile-menu-open' : ''}`} style={sidebarWidth ? { '--sidebar-width': `${sidebarWidth}px` } as React.CSSProperties : undefined}>
      {drawerOpen && <button type="button" className="mobile-scrim" aria-hidden="true" tabIndex={-1} onClick={() => setMobileMenu(false)} />}
      <aside id="workspace-navigation" ref={sidebarRef} className="sidebar" aria-label="Workspace navigation">
        <div className="brand-row">
          <button className="brand" type="button" disabled={loading || busy} onClick={() => newSession()}><BrandMark /><span>Study<span> AI</span></span></button>
          <button className="icon-button collapse-desktop" title="Collapse sidebar" aria-label="Collapse sidebar" onClick={() => setSidebar(false)}><PanelLeft size={17} /></button>
          <button ref={closeRef} className="icon-button close-mobile" title="Close navigation" aria-label="Close navigation" onClick={() => setMobileMenu(false)}><X size={19} /></button>
        </div>
        <button className="new-session" type="button" disabled={loading || busy} onClick={() => newSession(view === 'project' ? viewProjectId : undefined)}><Plus size={18} /><span>New session</span></button>

        <div className="sidebar-scroll">
          <div className="nav-group">
            <div className="nav-label">Workspace</div>
            {sidebarLinks.map(({ id, label, icon: Icon }) => <button key={id} type="button" className={`nav-item ${view === id ? 'nav-active' : ''}`} disabled={busy} aria-current={view === id ? 'page' : undefined} onClick={() => openView(id)}><Icon size={17} /><span>{label}</span>{id === 'reviews' && dueCount > 0 && <span className="nav-count">{dueCount}</span>}{id === 'history' && <kbd>⌘ K</kbd>}</button>)}
          </div>

          <div className="nav-group projects-nav">
            <div className="nav-label">Projects <button className="icon-button tiny" aria-label="Create project" title="Create project" onClick={() => showModal('project')}><Plus size={15} /></button></div>
            {data?.projects.map(item => <button className={`nav-item ${view === 'project' && viewProjectId === item.id ? 'nav-active' : ''}`} key={item.id} type="button" disabled={busy} onClick={() => openView('project', item.id)}><Folder size={17} color={/^#[\da-f]{6}$/i.test(item.color) ? item.color : undefined} /><span>{item.title}</span></button>)}
            {data && !data.projects.length && <button className="nav-item add-project" type="button" onClick={() => showModal('project')}><Folder size={17} /><span>Create a project</span></button>}
          </div>

          <div className="nav-group history-nav">
            <div className="nav-label">Recent sessions</div>
            {data?.sessions.filter(item => !item.archived).slice(0, 7).map(item => <button type="button" className={`nav-item ${view === 'study' && session?.session.id === item.id ? 'nav-active' : ''}`} disabled={busy} key={item.id} onClick={() => void openSession(item.id)}><MessageCircle size={16} /><span>{item.title}</span></button>)}
            {data && !data.sessions.some(item => !item.archived) && <p className="sidebar-empty">Your sessions will appear here.</p>}
          </div>
        </div>
        <div className="sidebar-footer">
          <button className="nav-item" type="button" disabled={!data || busy} onClick={() => showSettings('study')}><Settings2 size={18} /><span>Settings</span></button>
          <button className="account-button" type="button" disabled={!data || busy} onClick={() => showSettings('account')}><span className="avatar">{data?.user.isGuest !== false ? 'G' : data.user.name.slice(0, 1).toUpperCase()}</span><span><strong>{data?.user.isGuest !== false ? 'Guest learner' : data.user.name}</strong><small>{data?.user.isGuest !== false ? 'Personal workspace' : 'Study account'}</small></span><ChevronDown size={14} /></button>
        </div>
        <div className="sidebar-resizer" role="separator" tabIndex={0} aria-orientation="vertical" aria-label="Resize sidebar" aria-valuemin={182} aria-valuemax={360} aria-valuenow={sidebarWidth ?? 246}
          onPointerDown={event => {
            const width = event.currentTarget.parentElement?.getBoundingClientRect().width ?? 246
            resizeStart.current = { x: event.clientX, width }
            event.currentTarget.setPointerCapture(event.pointerId)
          }}
          onPointerMove={event => {
            const start = resizeStart.current
            if (start) setSidebarWidth(Math.max(182, Math.min(360, start.width + event.clientX - start.x)))
          }}
          onLostPointerCapture={() => { resizeStart.current = null }}
          onKeyDown={event => {
            const width = sidebarWidth ?? event.currentTarget.parentElement?.getBoundingClientRect().width ?? 246
            const next = { ArrowLeft: width - 10, ArrowRight: width + 10, Home: 182, End: 360 }[event.key]
            if (next !== undefined) { event.preventDefault(); setSidebarWidth(Math.max(182, Math.min(360, next))) }
          }} />
      </aside>

      <main className="main-shell" inert={drawerOpen}>
        <header className="topbar">
          <div className="breadcrumbs">
            <button ref={openerRef} type="button" className="icon-button open-mobile" aria-label="Open navigation" aria-expanded={drawerOpen} aria-controls="workspace-navigation" onClick={() => setMobileMenu(true)}><Menu size={20} /></button>
            {!sidebar && <button className="icon-button reopen-desktop" type="button" title="Expand sidebar" aria-label="Expand sidebar" onClick={() => setSidebar(true)}><PanelLeft size={18} /></button>}
            <span className="crumb-root">Workspace</span><ChevronRight size={14} className="crumb-chevron" />
            <span className="crumb-current">{visibleTitle}</span>
            {view === 'study' && session && <button ref={manageSessionRef} className="icon-button tiny" type="button" aria-label="Manage session" title="Manage session" onClick={() => showModal('session')} disabled={busy}><Ellipsis size={18} /></button>}
            {view === 'project' && project && <button className="icon-button tiny" type="button" aria-label="Manage project" title="Manage project" onClick={() => showModal('manage-project')}><Ellipsis size={18} /></button>}
          </div>
          <div className="topbar-actions">
            {view === 'study' && (!session || session.session.temporary) && <button type="button" disabled={busy || !!session || !!teachingReviewConceptId}
              className={`button temporary-toggle ${(session?.session.temporary ?? temporaryDraft) ? 'selected' : ''}`} aria-pressed={session?.session.temporary ?? temporaryDraft}
              aria-label="Temporary study" title="Temporary study keeps session history and pauses learning memory" onClick={() => setTemporaryDraft(!temporaryDraft)}>
              <Clock3 size={16} /><span>Temporary</span>
            </button>}
            <button ref={workspaceTriggerRef} type="button" className={`button workspace-toggle ${pane ? 'selected' : ''}`} aria-label="Learning workspace" aria-pressed={pane} onClick={() => { setPane(!pane); setExpanded(false) }}><PanelRight size={16} /><span>Learning workspace</span></button>
          </div>
        </header>
        <div className={`split-layout ${pane ? 'pane-open' : ''} ${expanded ? 'pane-expanded' : ''}`}>
          <div ref={primaryWorkspaceRef} className="primary-workspace" inert={overlayOpen}>
            {view === 'study' ? <>
              <nav className="mode-nav" aria-label="Learning modes">
                {modeOrder.map(id => { const Icon = modeInfo[id].icon; return <button key={id} type="button" className={id === mode ? 'selected' : ''} aria-pressed={id === mode} disabled={loading || busy || archivedStudy} onClick={() => void switchMode(id)}><Icon size={16} /><span>{modeInfo[id].label}</span></button> })}
              </nav>
              {plan && <div className="study-plan-bar">
                <button type="button" className="button quiet small" onClick={() => openArtifact(plan)}><Route size={15} aria-hidden="true" /> Study plan</button>
                <span aria-live="polite">{currentPlanStep ? `Current step: ${currentPlanStep.title}` : 'All steps complete'}</span>
              </div>}
              {issue && <div className="page-notice"><p className="notice error" role="alert">{issue}{!data && !loading && <button className="button small" type="button" onClick={() => window.location.reload()}>Reload workspace</button>}</p></div>}
              {turnNotice && !issue && <div className="page-notice"><p className="notice" role="status">{turnNotice}</p></div>}
              {showThread ? <>
                <div ref={attachThread} className="thread-scroll" role="region" aria-label="Study conversation" tabIndex={0}
                  onScroll={event => {
                    const thread = event.currentTarget
                    const atLatest = thread.scrollHeight - thread.clientHeight - thread.scrollTop <= 48
                    followThread.current = atLatest
                    setShowJumpToLatest(!atLatest)
                  }}><div className="thread">
                  {session?.messages.map((item, index) => <ChatMessage
                    key={item.id} message={item} artifacts={session.artifacts.filter(component => component.messageId === item.id)}
                    reasoningSummary={recentReasoning?.messageId === item.id ? recentReasoning.text : undefined}
                    onArtifact={openArtifact} onNote={showNote} busy={busy}
                    planLesson={mode === 'adaptive' && planStart >= 0 && index >= planStart && item.activity === 'learning'}
                    lessonReview={lessonReview?.messageId === item.id ? {
                      kind: lessonReview.kind,
                      run: () => void runActivity({ type: 'lesson-review', kind: lessonReview.kind, messageId: item.id })
                        .catch(error => setIssue(error.message)),
                    } : undefined}
                    onBranch={operation => { setBranch({ message: item, operation }); showModal('branch') }}
                    onFlashcards={() => {
                      void runActivity({ type: 'flashcards', message: item }).catch(error => setIssue(error.message))
                    }} />)}
                  {pending && <div className="chat-user"><div>{pending.content}</div></div>}
                  {pending && replyPhase && <div className="chat-assistant pending">
                    <div className="tutor-byline"><BrandMark size={14} /><strong>Study AI</strong></div>
                    <ReplyProgress phase={replyPhase} mode={pending.mode} streaming={Boolean(delta.trim())} hasReasoning={hasReasoning} />
                    {hasReasoning && <ReasoningSummary text={reasoningSummary} open />}
                    {delta && <div className="message-copy"><Markdown content={delta} /></div>}
                  </div>}
                </div></div>
                <div className="thread-composer">
                  {showJumpToLatest && <button className="button thread-jump" type="button" onClick={event => {
                    if (event.detail === 0) threadScrollRef.current?.focus({ preventScroll: true })
                    followLatest()
                  }}><ArrowDown size={15} aria-hidden="true" /> Jump to latest</button>}
                  {composer}
                </div>
              </> : <div className="welcome-scroll"><div className="welcome">
                <section className="open-page" aria-labelledby="welcome-heading">
                  <h1 id="welcome-heading" className="open-page-title">{current.heading}</h1>
                  <p className="open-page-description">{current.description}</p>
                </section>
                {project && <div className="active-project"><Folder size={16} /> {project.title}<button type="button" className="icon-button tiny" aria-label="Clear project" onClick={() => setProjectId(undefined)}><X size={15} /></button></div>}
                {composer}
                <div className="start-section">
                  <div className="start-heading"><h2>Start with a topic</h2>{data?.sessions.some(item => !item.archived) && <button type="button" className="text-button" onClick={() => openView('history')}>Browse sessions <ChevronRight size={15} /></button>}</div>
                  <div className="starter-grid">
                    {starters.map(({ label, subtitle, icon: Icon, color, prompt }) => <button className="starter-card" type="button" key={label} disabled={loading || busy} onClick={() => pickStarter(mode === 'flashcards' ? `Create flashcards for ${label}.` : mode === 'plan' ? `Build a study plan for ${label}.` : mode === 'quiz' ? `Quiz me on ${label}.` : prompt)}><span className={`starter-icon ${color}`}><Icon size={20} /></span><span className="starter-copy"><strong>{label}</strong><small>{subtitle}</small></span><ArrowUpRight size={15} className="starter-arrow" /></button>)}
                  </div>
                </div>
                <div className="welcome-footer"><span className="welcome-footer-note"><Keyboard size={15} /> {loading ? 'Opening your workspace…' : 'Enter to send · Shift + Enter for a new line'}</span>{data && <button className="text-button" type="button" onClick={() => showSettings('provider')}>{providerReady && provider?.funding === 'local' ? 'Local inference' : 'Manage AI providers'}</button>}</div>
              </div></div>}
            </> : <>
              {issue && <div className="page-notice"><p className="notice error" role="alert">{issue}</p></div>}
              {data && <Library key={`${view}:${scopedProjectId}`} view={view} data={data} project={project}
                openSession={id => void openSession(id)} openArtifact={openArtifact} openMaterial={item => void showMaterial(item)} openNote={showNote}
                openKnowledge={item => { setSelectedConcept(item); showModal('knowledge') }} dueCards={dueCards} dueRetention={dueRetention} checkRetention={startRetentionCheck}
                openExample={openExample} upload={items => void addLibraryFiles(items)} importDeck={file => void importDeck(file)} />}
            </>}
          </div>
          {pane && <aside ref={paneRef} tabIndex={-1} className="workspace-pane" aria-label="Learning workspace">
            {artifact ? <>
              <LearningWorkspace key={artifact.id} artifact={artifact} onPatch={patchArtifact} onAction={onArtifactAction}
                onEdit={editArtifact} initialDueOnly={data?.settings.deckDueOnly} draftAccountId={data?.user.id}
                saveIssue={artifactIssue && { ...artifactIssue, recover: () => artifactQueue.recover(artifact.id) }}
                onQuizSummary={id => api<QuizSummary>(`/artifacts/${id}/quiz-summary`)}
                expanded={expanded} onExpand={() => setExpanded(!expanded)} onClose={() => { setPane(false); setExpanded(false) }} />
              {sourceMaterial && <div className="pane-actions"><button type="button" className="button primary" disabled={busy}
                onClick={() => void useMaterial()}>{sourceNeedsNewSession ? 'Start a new session' : 'Use as study source'}</button></div>}
            </> : <div className="pane-empty"><div className="pane-heading"><strong>Learning workspace</strong><button type="button" className="icon-button" aria-label="Close learning workspace" onClick={() => setPane(false)}><X size={19} /></button></div>
              <div className="pane-empty-inner"><div className="pane-illustration"><PanelRight size={28} /></div><h2>Study side by side</h2><p>Open a file, deck, or roadmap here while you talk to your tutor.</p><button type="button" className="button" onClick={openExample}>Open example graph</button></div>
              {session?.materials.map(item => <button className="library-row" key={item.id} onClick={() => void showMaterial(item)}><FileText size={18} /><span><strong>{item.name}</strong></span></button>)}
              {session?.artifacts.map(item => <ArtifactCard key={item.id} artifact={toArtifact(item)} onOpen={() => openArtifact(item)} />)}
            </div>}
            {overlayOpen && busy && <div className="pane-actions"><button className="button composer-stop" type="button" disabled={replyPhase === 'stopping'} onClick={() => {
              stopResponse()
              paneRef.current?.focus({ preventScroll: true })
            }}><Square size={12} fill="currentColor" aria-hidden="true" />{replyPhase === 'stopping' ? 'Stopping…' : 'Stop response'}</button></div>}
          </aside>}
        </div>
      </main>

      {modal === 'settings' && data && <Dialog title="Settings" wide returnFocusRef={settingsReturnFocus} onClose={() => setModal(null)}>
        <Preferences tab={tab} data={data} selection={selection} onTab={setTab} onSelection={next => { setSelection(next); setConsent(false); setIssue('') }} onSettings={updateSettings} onIdentity={authChanged} onDataChange={refresh} />
      </Dialog>}
      {modal === 'plan-approval' && provider?.chatgptApproval && <ChatGPTApprovalDialog
        connectionId={provider.chatgptApproval.connectionId}
        onClose={() => setModal(null)}
        onApproved={async () => { await refresh(); setIssue('') }} />}
      {modal === 'activity' && activityConsent && provider && <Dialog title="Send study context" onClose={() => setModal(null)}>
        <p className="field-help">Allow {provider.name} to receive this request and relevant conversation history, learning memory, and study materials.</p>
        <div className="dialog-actions"><button className="button" type="button" onClick={() => setModal(null)}>Cancel</button>
          <button className="button primary" type="button" onClick={() => {
            setModal(null)
            void runActivity(activityConsent, true).catch(error => setIssue(error.message))
          }}>Allow and continue</button></div>
      </Dialog>}
      {modal === 'branch' && branch && session && <Dialog title={branch.operation === 'edit' ? 'Edit in a new branch' : 'Retry in a new branch'} onClose={() => setModal(null)}>
        <div className="fields">
          <p className="field-help">The new conversation includes earlier turns and opens with the prompt ready to send.</p>
          {dialogIssue && <p className="notice error" role="alert">{dialogIssue}</p>}
          <div className="dialog-actions"><button className="button" type="button" onClick={() => setModal(null)}>Cancel</button>
            <button className="button primary" type="button" disabled={dialogBusy} onClick={() => void dialogTask(async () => {
              const created = await api<{ session: Session; prompt: string }>(`/sessions/${session.session.id}/branches`, 'POST', {
                messageId: branch.message.id, operation: branch.operation,
              })
              await refresh()
              if (await openSession(created.session.id)) {
                setValue(created.prompt.slice(0, learnerMessageLimit))
                setModal(null)
              }
            })}>Open branch</button>
          </div>
        </div>
      </Dialog>}
      {modal === 'knowledge' && concept && <Dialog title={concept.concept} wide onClose={() => setModal(null)}>
        <KnowledgeEvidence key={concept.id} concept={concept} retentionDue={retentionCheckDue(concept, reviewClock)} onChanged={async () => { await refresh() }} onRemoved={() => setModal(null)}
          onRetentionCheck={data?.settings.memoryEnabled ? () => startRetentionCheck(concept) : undefined}
          onPractice={studyMode => {
            newSession(concept.projectId ?? undefined, studyMode)
            setValue(studyMode === 'flashcards' ? `Create flashcards to review ${concept.concept}.` : `Give me a multiple-choice quiz question about ${concept.concept}.`)
            setModal(null)
          }} />
      </Dialog>}
      {modal === 'project' && <Dialog title="New project" onClose={() => setModal(null)}><form className="fields" onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        const fields = new FormData(event.currentTarget)
        void dialogTask(async () => {
          const result = await api<Project>('/projects', 'POST', { title: fields.get('title'), color: fields.get('color') })
          await refresh()
          setModal(null)
          openView('project', result.id)
        })
      }}><label>Project name <input required name="title" maxLength={80} placeholder="e.g. Organic chemistry" autoFocus /></label><fieldset className="swatch-field"><legend>Color</legend>{tones.map((tone, index) => <label key={tone} style={{ '--swatch': tone } as React.CSSProperties}><input type="radio" name="color" value={tone} defaultChecked={index === 0} aria-label={['Violet', 'Green', 'Rose', 'Blue', 'Gold'][index]} /><span /></label>)}</fieldset>
        {dialogIssue && <p className="notice error" role="alert">{dialogIssue}</p>}
        <div className="dialog-actions"><button className="button primary" type="submit" disabled={dialogBusy}>Create project</button></div></form></Dialog>}
      {modal === 'manage-project' && project && <Dialog title="Manage project" onClose={() => setModal(null)}><form className="fields" onSubmit={event => {
        event.preventDefault()
        const fields = new FormData(event.currentTarget)
        void dialogTask(async () => {
          await api(`/projects/${project.id}`, 'PATCH', { title: fields.get('title') })
          await refresh()
          setModal(null)
        })
      }}><label>Project name <input name="title" defaultValue={project.title} maxLength={workspaceTitleLimit} required autoFocus /></label>
        {deleteConfirmation && <p className="field-help">Deleting the project moves its sessions, files, and notes to your general workspace and removes project-specific mastery records.</p>}
        {dialogIssue && <p className="notice error" role="alert">{dialogIssue}</p>}
        <div className="dialog-actions"><button className="button danger" type="button" disabled={dialogBusy} onClick={() => {
          if (!deleteConfirmation) { setDeleteConfirmation(true); return }
          void dialogTask(async () => {
            await api(`/projects/${project.id}`, 'DELETE')
            const next = await refresh()
            setSession(previous => {
              const updated = next.sessions.find(item => item.id === previous?.session.id)
              return previous && updated ? { ...previous, session: updated } : previous
            })
            setViewProjectId(undefined)
            setProjectId(previous => previous === project.id ? undefined : previous)
            setModal(null)
            openView('library')
          })
        }}>{deleteConfirmation ? 'Confirm delete project' : 'Delete project'}</button><button className="button primary" type="submit" disabled={dialogBusy}>Save changes</button></div>
      </form></Dialog>}
      {modal === 'note' && <Dialog title={note ? 'Edit study note' : 'New study note'} wide closeDisabled={dialogBusy} onClose={() => setModal(null)}><form className="fields" onSubmit={event => {
        event.preventDefault()
        submitNote(event.currentTarget)
      }}><label>Title <input name="title" defaultValue={noteDraft?.title} maxLength={workspaceTitleLimit} required autoFocus readOnly={dialogBusy} /></label><label>Note <textarea name="content" defaultValue={noteDraft?.content} rows={9} maxLength={60000} placeholder="Write in Markdown…" readOnly={dialogBusy} /></label>
        {note && <div className="note-study-actions" aria-label="Study from this note">
          <button className="button" type="button" disabled={dialogBusy} onClick={event => submitNote(event.currentTarget.form, 'personal')}><BookOpen size={15} /> Study note</button>
          <button className="button" type="button" disabled={dialogBusy} onClick={event => submitNote(event.currentTarget.form, 'flashcards')}><Layers size={15} /> Flashcards</button>
          <button className="button" type="button" disabled={dialogBusy} onClick={event => submitNote(event.currentTarget.form, 'quiz')}><Target size={15} /> Quiz</button>
        </div>}
        {dialogIssue && <p className="notice error" role="alert">{dialogIssue}</p>}
        <div className="dialog-actions"><button className="button quiet" type="button" onClick={event => exportNote(event.currentTarget)}><Download size={15} /> Export Markdown</button>{note && <button className="button danger" type="button" disabled={dialogBusy} onClick={() => {
          if (!deleteConfirmation) { setDeleteConfirmation(true); return }
          void dialogTask(async () => { await api(`/notes/${note.id}`, 'DELETE'); await refresh(); setModal(null) })
        }}>{deleteConfirmation ? 'Confirm delete note' : 'Delete note'}</button>}<button className="button primary" type="submit" disabled={dialogBusy}>Save note</button></div></form></Dialog>}
      {modal === 'session' && session && <Dialog title="Manage session" onClose={() => setModal(null)} fallbackFocusRef={manageSessionRef}><form className="fields" onSubmit={event => {
        event.preventDefault()
        const fields = new FormData(event.currentTarget)
        const id = session.session.id
        void dialogTask(async () => {
          const updated = await api<Session>(`/sessions/${id}`, 'PATCH', { title: fields.get('title'), projectId: fields.get('project') || null, archived: fields.has('archived') })
          setSession(previous => previous ? { ...previous, session: updated } : previous)
          setProjectId(updated.projectId ?? undefined)
          await refresh()
          setModal(null)
        })
      }}><label>Session name <input name="title" defaultValue={session.session.title} required maxLength={workspaceTitleLimit} autoFocus /></label><label>Project <span className="select"><select name="project" defaultValue={session.session.projectId ?? ''}><option value="">No project</option>{data?.projects.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select><ChevronDown size={15} /></span></label><label className="check-field"><input type="checkbox" name="archived" defaultChecked={session.session.archived} /> Archive this session</label>
        {session.session.parentSessionId && <button className="button" type="button" onClick={() => { const id = session.session.parentSessionId; setModal(null); if (id) void openSession(id) }}>Open parent session</button>}
        {dialogIssue && <p className="notice error" role="alert">{dialogIssue}</p>}
        <div className="dialog-actions"><button className="button danger" type="button" disabled={dialogBusy} onClick={() => {
          if (!deleteConfirmation) { setDeleteConfirmation(true); return }
          void dialogTask(async () => {
            await api(`/sessions/${session.session.id}`, 'DELETE')
            if (data) {
              clearDraft(data.user.id, session.session.id)
              for (const turn of pendingTurns(data.user.id, session.session.id)) forgetTurn(data.user.id, session.session.id, turn.id)
            }
            await refresh()
            newSession()
            setModal(null)
          })
        }}>{deleteConfirmation ? 'Confirm delete session' : 'Delete session'}</button><button className="button primary" type="submit" disabled={dialogBusy}>Save changes</button></div></form></Dialog>}
    </div>
  )
}

type NoteDraft = { title: string; content: string }

function canonicalCitationUrl(value: string) {
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : undefined
  } catch {
    return undefined
  }
}

function sourceCitationUrls(artifacts: Artifact[]) {
  const sourceLists = artifacts.flatMap(({ component }) => component.type === 'sources' ? [component.sources] : [])
  const citations = new Map<string, string>()
  if (sourceLists.length !== 1) return citations
  sourceLists[0].forEach((source, index) => {
    const url = canonicalCitationUrl(source.url)
    if (url) citations.set(`S${index + 1}`, url)
  })
  return citations
}

function Markdown({ content, citations }: { content: string; citations?: ReadonlyMap<string, string> }) {
  return <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]} components={{
    a: ({ node: _node, href, children }) => {
      const label = typeof children === 'string' ? children
        : Array.isArray(children) && children.length === 1 && typeof children[0] === 'string' ? children[0] : undefined
      const allowed = label ? citations?.get(label) : undefined
      const destination = href ? canonicalCitationUrl(href) : undefined
      return allowed && destination === allowed
        ? <a href={allowed} target="_blank" rel="noopener noreferrer">{children}</a>
        : <span>{children}</span>
    },
    img: ({ alt }) => <span>{alt ? `[Image: ${alt}]` : '[Image]'}</span>,
  }}>{content}</ReactMarkdown>
}

function ReasoningSummary({ text, open }: { text: string; open?: boolean }) {
  return <details className="reply-reasoning" open={open}>
    <summary>Reasoning summary</summary>
    <div className="reply-reasoning-copy"><div className="message-copy"><Markdown content={text} /></div></div>
  </details>
}

function ChatMessage({ message, artifacts, onArtifact, onNote, onFlashcards, onBranch, busy, reasoningSummary, lessonReview, planLesson }: {
  message: Message; artifacts: Artifact[]; onArtifact: (artifact: Artifact) => void; onNote: (draft: NoteDraft) => void
  onFlashcards: () => void; onBranch: (operation: BranchOperation) => void; busy: boolean
  reasoningSummary?: string
  lessonReview?: { kind: LessonReview; run: () => void }; planLesson: boolean
}) {
  const cards = artifacts.length > 0 ? <div className="inline-artifacts">{artifacts.map(item => <ArtifactCard key={item.id} artifact={toArtifact(item)} onOpen={() => onArtifact(item)} />)}</div> : null
  const citations = sourceCitationUrls(artifacts)
  return message.role === 'user' ? <>
    <div className="chat-user"><button type="button" className="icon-button tiny" aria-label="Edit in a new branch" title="Edit in a new branch" disabled={busy} onClick={() => onBranch('edit')}><Pencil size={15} /></button><div>{message.content}</div></div>
    {cards}
  </> : <article className="chat-assistant">
    <div className="tutor-byline"><BrandMark size={14} /><strong>Study AI</strong>{message.activity && <span className="activity-badge">{message.activity}</span>}
      <div className="chat-message-actions">
        <button type="button" className="icon-button tiny" title="Retry in a new branch" aria-label="Retry in a new branch" disabled={busy} onClick={() => onBranch('retry')}><RotateCcw size={15} /></button>
        <button type="button" className="icon-button tiny" title="Save as note" aria-label="Save as note" onClick={() => onNote({ title: message.content.split('\n').find(Boolean)?.replace(/^#+\s*/, '').trim().slice(0, 100) || 'Study note', content: message.content })}><NotebookPen size={17} /></button>
      </div>
    </div>
    {reasoningSummary && <ReasoningSummary text={reasoningSummary} />}
    <div className="message-copy"><Markdown content={message.content} citations={citations} /></div>
    {cards}
    {lessonReview ? <div className="lesson-review">
      <button type="button" className="button quiet small" disabled={busy} onClick={lessonReview.run}>
        {lessonReview.kind === 'flashcards' ? <><Layers size={15} aria-hidden="true" /> Review with flashcards</>
          : <><Target size={15} aria-hidden="true" /> Try one question</>}
      </button>
    </div> : !planLesson && !artifacts.some(item => item.component.type === 'flashcards') && flashcardOffer(message.content) &&
      <div className="inline-artifacts"><button type="button" className="button" disabled={busy} onClick={onFlashcards}>
        <Layers size={16} /> Generate flashcards
      </button></div>}
  </article>
}
