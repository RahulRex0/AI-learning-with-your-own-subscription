import { useEffect, useState } from 'react'
import { CalendarClock, Layers, Target, Trash2 } from 'lucide-react'
import { api, type Knowledge } from './api'
import { formatDate, masteryStatusLabels, retentionCheckDue, teachingCheckLabels, type TeachingCheckPurpose } from './study'

interface Evidence {
  sourceType: 'tutor' | 'card' | 'quiz'
  sourceId: string
  score: number
  misconception: string | null
  createdAt: string
  purpose?: TeachingCheckPurpose | null
  outcome?: 'independent' | 'supported' | 'partial' | 'incorrect' | null
}

const sources: Record<Evidence['sourceType'], string> = { tutor: 'Tutor assessment', quiz: 'Quiz answer', card: 'Flashcard review' }
const outcomes: Record<NonNullable<Evidence['outcome']>, string> = {
  independent: 'Correct independently', supported: 'Correct with support', partial: 'Partially correct', incorrect: 'Incorrect',
}

interface Props {
  concept: Knowledge
  onChanged: () => Promise<void>
  onRemoved: () => void
  onPractice: (mode: 'quiz' | 'flashcards') => void
  onRetentionCheck?: () => void
}

export function KnowledgeEvidence({ concept, onChanged, onRemoved, onPractice, onRetentionCheck }: Props) {
  const [misconception, setMisconception] = useState(concept.misconception ?? '')
  const [records, setRecords] = useState<Evidence[]>()
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [issue, setIssue] = useState('')

  useEffect(() => {
    let active = true
    api<{ evidence: Evidence[] }>(`/knowledge/${concept.id}/evidence`).then(result => {
      if (active) setRecords(result.evidence)
    }).catch((error: Error) => {
      if (active) setIssue(error.message)
    })
    return () => { active = false }
  }, [concept.id])

  async function save(remove = false) {
    setBusy(true)
    setIssue('')
    setNotice('')
    try {
      if (remove) {
        await api(`/knowledge/${concept.id}`, 'DELETE')
        await onChanged()
        onRemoved()
        return
      }
      await api(`/knowledge/${concept.id}`, 'PATCH', { misconception: misconception.trim() || null })
      await onChanged()
      setNotice('Learning memory updated.')
    } catch (error) {
      setIssue((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const mastery = Math.round(concept.mastery)
  const retentionDue = retentionCheckDue(concept)
  return <>
    <div className="evidence-summary">
      {concept.masteryStatus && <div><strong>{masteryStatusLabels[concept.masteryStatus]}</strong></div>}
      {concept.masteryStatus === 'provisional' && <p>You applied this concept independently. Pass a later check to verify retention.</p>}
      {concept.masteryStatus === 'verified' && <p>You applied this concept independently again after a delay.</p>}
      <div><strong>{mastery}%</strong> estimated mastery</div>
      <progress value={mastery} max={100} aria-label="Estimated mastery" />
      <p>{concept.evidenceCount} recorded {concept.evidenceCount === 1 ? 'assessment' : 'assessments'}</p>
      {concept.verificationDueAt ? <p><CalendarClock size={15} /> {retentionDue ? 'Retention check is due' : `Retention check on ${formatDate(concept.verificationDueAt)}`}</p>
        : concept.dueAt && <p><CalendarClock size={15} /> Suggested review {formatDate(concept.dueAt)}</p>}
    </div>
    <div className="dialog-actions evidence-actions">
      <button type="button" className="button" onClick={() => onPractice('flashcards')}><Layers size={15} /> Create flashcards</button>
      <button type="button" className={`button${retentionDue && onRetentionCheck ? '' : ' primary'}`} onClick={() => onPractice('quiz')}><Target size={15} /> Practice in a quiz</button>
      {retentionDue && onRetentionCheck && <button type="button" className="button primary" onClick={onRetentionCheck}><CalendarClock size={15} /> Check retention</button>}
    </div>
    <form className="fields" onSubmit={event => { event.preventDefault(); void save() }}>
      <label>Learning note
        <textarea rows={3} maxLength={380} value={misconception} placeholder="Record a knowledge gap or correction…" onChange={event => setMisconception(event.target.value)} />
      </label>
      <div className="dialog-actions">
        {confirm && <button type="button" className="button" onClick={() => setConfirm(false)}>Cancel</button>}
        <button type="button" className="button danger" disabled={busy} onClick={() => confirm ? void save(true) : setConfirm(true)}>
          <Trash2 size={15} /> {confirm ? 'Confirm removal' : 'Remove concept'}
        </button>
        <button type="submit" className="button" disabled={busy}>Save learning note</button>
      </div>
    </form>
    {issue && <p className="notice error" role="alert">{issue}</p>}
    {notice && <p className="notice" role="status">{notice}</p>}
    <section className="list-section" aria-label="Assessment history">
      <h3>Assessment history</h3>
      {records?.length ? <ul className="evidence-history">
        {records.map((record, index) => <li className="library-row" key={`${record.sourceId}:${index}`}>
          <span><strong>{record.purpose ? teachingCheckLabels[record.purpose] : sources[record.sourceType]}</strong><small>{[formatDate(record.createdAt), record.outcome && outcomes[record.outcome], record.misconception].filter(Boolean).join(' · ')}</small></span>
          <span className="knowledge-score">{Math.round(record.score)}%</span>
        </li>)}
      </ul> : <p className="empty-line">{records ? 'No assessments have been recorded.' : 'Loading assessments…'}</p>}
    </section>
  </>
}
