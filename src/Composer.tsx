import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { ArrowUp, BrainCircuit, CalendarClock, ChevronDown, Cpu, Globe2, Paperclip, Square, X } from 'lucide-react'
import { learnerMessageLimit, type ProviderInfo, type ReasoningEffort } from '../shared/protocol'
import type { QuizOptions } from '../shared/quiz'
import { isStudyFile, studyFileAccept, studyFileFormat, studyFileTypes } from '../shared/uploads'
import type { Material } from './api'
import { chatGPTUsage } from './ChatGPTConnection'
import { ReasoningEffortOptions } from './ReasoningEffortOptions'
import { VoiceInput } from './VoiceInput'

interface Props {
  value: string
  setValue: (text: string) => void
  onDictate: (text: string) => void
  placeholder: string
  files: File[]
  setFiles: (files: File[]) => void
  linkedMaterials: Material[]
  removeLinked: (id: string) => void
  onSend: () => void
  onStop: () => void
  onProvider: () => void
  onReviewPlanApproval?: () => void
  provider?: ProviderInfo
  model?: string
  planEffort?: {
    options: ReasoningEffort[]
    defaultEffort?: ReasoningEffort
    value?: ReasoningEffort
    onChange: (effort?: ReasoningEffort) => void
  }
  ready: boolean
  unavailableChatGPTModel: boolean
  loading: boolean
  busy: boolean
  stopping: boolean
  search: boolean
  searchAvailable: boolean
  onSearch: (search: boolean) => void
  searchQuery: string
  onSearchQuery: (query: string) => void
  consent: boolean
  onConsent: (consent: boolean) => void
  sourcesOnly: boolean
  onSourcesOnly: (active: boolean) => void
  quizOptions?: QuizOptions
  onQuizOptions: (options: QuizOptions) => void
  retentionCheck?: { concept?: string; cancel: () => void }
}

export function Composer(props: Props) {
  const messageField = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const consentField = useRef<HTMLInputElement>(null)
  const approvalHintId = useId()
  const [fileIssue, setFileIssue] = useState('')
  const [approvalPromptFor, setApprovalPromptFor] = useState<ProviderInfo['id']>()
  const { planEffort } = props
  const locked = props.loading || props.busy
  const chatgptPlan = props.ready && props.provider?.id === 'chatgpt'
  const cloudProvider = props.ready && !chatgptPlan && props.provider?.funding !== 'local' ? props.provider : undefined
  const canSend = !props.unavailableChatGPTModel && Boolean(props.value.trim() || props.files.length || props.linkedMaterials.length)
  const showApprovalPrompt = cloudProvider && canSend && !props.consent && approvalPromptFor === cloudProvider.id
  const modelName = props.provider?.modelNames?.[props.model ?? ''] || props.model || props.provider?.name

  function requestSend() {
    if (!canSend || locked) return
    if (cloudProvider && !props.consent) {
      setApprovalPromptFor(cloudProvider.id)
      consentField.current?.focus()
      return
    }
    setApprovalPromptFor(undefined)
    props.onSend()
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    requestSend()
  }

  if (props.busy) {
    return <div className="composer-block">
      <div className="composer-waiting">
        {modelName && <div className="composer-waiting-model"><Cpu size={16} aria-hidden="true" /><span>{modelName}</span></div>}
        <button className="button composer-stop" type="button" disabled={props.stopping} onClick={props.onStop}>
          <Square size={12} fill="currentColor" aria-hidden="true" />
          {props.stopping ? 'Stopping…' : 'Stop response'}
        </button>
      </div>
    </div>
  }

  return (
    <div className="composer-block">
      <form className="composer" onSubmit={submit} onClick={event => {
        if (event.target === event.currentTarget) messageField.current?.focus()
      }}>
        {(props.retentionCheck || props.files.length > 0 || props.linkedMaterials.length > 0) && <div className="attachments">
          {props.retentionCheck && <span className="file-chip"><CalendarClock size={14} /><span>Retention check{props.retentionCheck.concept ? ` · ${props.retentionCheck.concept}` : ''}</span>
            <button type="button" disabled={locked} title="Cancel retention check" aria-label="Cancel retention check" onClick={() => { props.retentionCheck?.cancel(); messageField.current?.focus() }}><X size={14} /></button>
          </span>}
          {props.files.map((file, index) => <FileChip file={file} key={`${file.name}-${index}`} disabled={locked} remove={() => props.setFiles(props.files.filter((_, i) => i !== index))} />)}
          {props.linkedMaterials.map(file => <span className="file-chip" key={file.id}><Paperclip size={13} /><span>{file.name}</span><button type="button" disabled={locked} title={`Remove ${file.name}`} aria-label={`Remove ${file.name}`} onClick={() => props.removeLinked(file.id)}><X size={14} /></button></span>)}
        </div>}
        <textarea ref={messageField} rows={2} aria-label="Message your tutor" disabled={props.loading} value={props.value} placeholder={props.placeholder} onChange={event => props.setValue(event.target.value)} maxLength={learnerMessageLimit} onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            requestSend()
          }
        }} />
        <div className="composer-tools">
          <div className="composer-options">
            <input type="file" multiple accept={studyFileAccept} ref={picker} disabled={locked} hidden onChange={event => {
              if (locked) return
              const selected = Array.from(event.target.files ?? [])
              const allowed = selected.filter(isStudyFile)
              const additions = [...props.files, ...allowed].slice(0, 4)
              props.setFiles(additions)
              setFileIssue(allowed.length < selected.length ? `Choose ${studyFileTypes} up to 5 MB.` : allowed.length + props.files.length > 4 ? 'Attach up to four files per message.' : '')
              event.target.value = ''
            }} />
            <button className="tool-button" type="button" disabled={locked} onClick={() => picker.current?.click()} title="Attach study materials"><Paperclip size={17} /><span>Attach</span></button>
            <button className={`tool-button ${props.search ? 'active' : ''}`} type="button" aria-pressed={props.search} onClick={() => props.onSearch(!props.search)} title={props.searchAvailable ? 'Use web search for this message' : 'Web search requires a search provider on the server'} disabled={locked || !props.searchAvailable}><Globe2 size={17} /><span>Web search</span></button>
            {(props.files.length > 0 || props.linkedMaterials.length > 0 || props.sourcesOnly) && <label className="source-toggle"><input type="checkbox" disabled={locked} checked={props.sourcesOnly} onChange={event => props.onSourcesOnly(event.target.checked)} /> Materials only</label>}
            <VoiceInput disabled={locked} onTranscript={props.onDictate} />
          </div>
          <div className="composer-submit">
            {planEffort && <span className="effort-picker">
              <BrainCircuit className="effort-icon" size={15} aria-hidden="true" />
              <select className="tool-button" aria-label="Reasoning effort" title="Reasoning effort" disabled={locked}
                value={planEffort.value ?? ''} onChange={event => {
                  const value = event.currentTarget.value
                  planEffort.onChange(planEffort.options.find(effort => effort === value))
                }}>
                <ReasoningEffortOptions efforts={planEffort.options} defaultEffort={planEffort.defaultEffort} />
              </select>
              <ChevronDown className="effort-chevron" size={13} aria-hidden="true" />
            </span>}
            <button type="button" className="tool-button provider-button" disabled={locked} onClick={props.onProvider} title="Choose AI provider and model"><Cpu size={16} /><span>{props.unavailableChatGPTModel ? 'Choose ChatGPT model' : props.ready ? modelName : 'Choose model'}</span><ChevronDown size={13} /></button>
            <button className="send-button" title="Send message" aria-label="Send message" type="submit" disabled={locked || !canSend}><ArrowUp size={20} /></button>
          </div>
        </div>
        {props.quizOptions && <QuizSetup options={props.quizOptions} onChange={props.onQuizOptions} busy={locked} />}
      </form>
      {fileIssue && <p className="microcopy" role="status">{fileIssue}</p>}
      {props.unavailableChatGPTModel && <p className="microcopy" role="status">{props.provider?.models.length
        ? 'The selected ChatGPT model is unavailable.'
        : 'No ChatGPT models are available. Check your connection in AI providers.'}</p>}
      {chatgptPlan && <p className="microcopy plan-usage">
        {props.provider?.chatgptApproval?.granted ? 'Using ChatGPT plan' : props.onReviewPlanApproval
          ? <button type="button" className="text-button" onClick={props.onReviewPlanApproval}>Review ChatGPT approval</button>
          : 'ChatGPT approval required'}
        <a href={chatGPTUsage} target="_blank" rel="noopener noreferrer">Manage usage</a>
      </p>}
      {cloudProvider && canSend && <label className="consent">
        <input ref={consentField} type="checkbox" checked={props.consent} disabled={locked}
          aria-describedby={showApprovalPrompt ? approvalHintId : undefined}
          onChange={event => {
            setApprovalPromptFor(undefined)
            props.onConsent(event.target.checked)
          }} />
        <span>Allow {cloudProvider.name} to receive this message and relevant conversation history, learning memory, and study materials.</span>
      </label>}
      {showApprovalPrompt && <p className="microcopy consent-prompt" id={approvalHintId} role="alert">Check the box to approve this message, then press Send.</p>}
      {props.search && <label className="search-query">Web query <input placeholder="Use keywords from your message" readOnly={locked} value={props.searchQuery} maxLength={400} onChange={event => props.onSearchQuery(event.target.value)} /><small>Sent to the configured search provider.</small></label>}
    </div>
  )
}

function QuizSetup({ options, onChange, busy }: { options: QuizOptions; onChange: (options: QuizOptions) => void; busy: boolean }) {
  return <details className="quiz-setup">
    <summary>Quiz options{options.length !== null && <span> · {options.length} questions</span>}</summary>
    <fieldset className="quiz-setup-fields" disabled={busy} aria-label="Quiz options">
      <label>Quiz difficulty
        <select value={options.difficulty} onChange={event => onChange({ ...options, difficulty: event.target.value as QuizOptions['difficulty'] })}>
          <option value="adaptive">Adaptive</option>
          <option value="beginner">Beginner</option>
          <option value="intermediate">Intermediate</option>
          <option value="advanced">Advanced</option>
        </select>
      </label>
      <label>Question type
        <select value={options.questionType} onChange={event => onChange({ ...options, questionType: event.target.value as QuizOptions['questionType'] })}>
          <option value="adaptive">Adaptive</option>
          <option value="multiple-choice">Multiple choice</option>
          <option value="written">Written response</option>
          <option value="fill-in-the-blank">Fill in the blank</option>
          <option value="numerical">Numerical</option>
          <option value="scenario">Scenario</option>
        </select>
      </label>
      <label>Quiz length
        <select value={options.length ?? ''} onChange={event => onChange({ ...options, length: event.target.value ? Number(event.target.value) : null })}>
          <option value="">Continuous</option>
          {[3, 5, 10, 15, 20].map(length => <option key={length} value={length}>{length} questions</option>)}
        </select>
      </label>
    </fieldset>
  </details>
}

function FileChip({ file, disabled, remove }: { file: File; disabled: boolean; remove: () => void }) {
  const [thumbnail, setThumbnail] = useState('')
  useEffect(() => {
    if (studyFileFormat(file.name, file.type)?.kind !== 'image') {
      setThumbnail('')
      return
    }
    const url = URL.createObjectURL(file)
    setThumbnail(url)
    return () => URL.revokeObjectURL(url)
  }, [file])
  return <span className="file-chip">
    {/* eslint-disable-next-line @next/next/no-img-element */}
    {thumbnail ? <img src={thumbnail} alt="" /> : <Paperclip size={13} />}
    <span>{file.name}</span><button type="button" disabled={disabled} aria-label={`Remove ${file.name}`} onClick={remove}><X size={14} /></button>
  </span>
}
