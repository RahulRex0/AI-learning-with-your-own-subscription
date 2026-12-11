import { ArrowUpRight, BookOpen, CalendarClock, Clock3, FileText, Layers, LineChart, Map, NotebookPen, Plus, Search, Sparkles } from 'lucide-react'
import { useEffect, useState } from 'react'
import { studyFileAccept } from '../shared/uploads'
import { api, type Artifact, type Knowledge, type Material, type Note, type Project, type Session, type Workspace } from './api'
import { formatDate, masteryStatusLabels, modeInfo, type cardReviewSchedule } from './study'

interface Props {
  view: 'library' | 'reviews' | 'history' | 'project'
  data: Workspace
  project?: Project
  openSession: (id: string) => void
  openArtifact: (artifact: Artifact, cardIndex?: number) => void
  openMaterial: (material: Material) => void
  openNote: (note?: Note) => void
  openKnowledge: (concept: Knowledge) => void
  dueCards: ReturnType<typeof cardReviewSchedule>['due']
  dueRetention: Knowledge[]
  checkRetention: (concept: Knowledge) => void
  openExample: () => void
  upload: (files: File[]) => void
  importDeck: (file: File) => void
}

export function Library({ view, data, project, openSession, openArtifact, openMaterial, openNote, openKnowledge, dueCards, dueRetention, checkRetention, openExample, upload, importDeck }: Props) {
  const [query, setQuery] = useState('')
  const [includeArchived, setIncludeArchived] = useState(false)
  const [searchResult, setSearchResult] = useState<{ term: string; sessions: Session[] }>()
  const [searchError, setSearchError] = useState('')
  const projectId = project?.id
  const keyword = query.trim().toLocaleLowerCase()
  const matches = (title: string) => title.toLocaleLowerCase().includes(keyword)
  const filterSessions = view === 'project' || view === 'history'
  useEffect(() => {
    if (!filterSessions || !keyword) return
    let active = true
    const timer = window.setTimeout(() => {
      api<Session[]>(`/sessions?archived=true&q=${encodeURIComponent(keyword)}`).then(sessions => {
        if (active) { setSearchResult({ term: keyword, sessions }); setSearchError('') }
      }).catch((error: Error) => {
        if (active) setSearchError(error.message)
      })
    }, 180)
    return () => { active = false; window.clearTimeout(timer) }
  }, [filterSessions, keyword])
  const inScope = (session: Session) => (view !== 'project' || session.projectId === projectId) && (!session.archived || includeArchived)
  const sessions = (keyword && searchResult?.term === keyword ? searchResult.sessions : keyword ? data.sessions.filter(item => matches(item.title)) : data.sessions)
    .filter(inScope)
  const notes = data.notes.filter(note => (view !== 'project' || note.projectId === projectId) && matches(note.title))
  const materials = data.materials.filter(material => (view !== 'project' || material.projectId === projectId) && matches(material.name))
  const scopedSessionIds = new Set(data.sessions.filter(inScope).map(session => session.id))
  const decks = data.artifacts.filter(artifact => (view !== 'project' || scopedSessionIds.has(artifact.sessionId)) && ['flashcards', 'roadmap'].includes(artifact.component.type) && matches(artifact.component.title))
  const title = { library: 'Study library', reviews: 'Revision queue', history: 'Session history', project: project?.title ?? 'Project' }[view]
  const summary = { library: 'Find the study materials, decks, roadmaps, and notes you have saved.', reviews: 'Review due cards, check retention, and revisit concepts that need practice.', history: 'Search and resume your previous study sessions.', project: 'Keep related sessions and study materials in one place.' }[view]

  return <section className="library-page">
    <div className="page-heading"><h1>{title}</h1><p>{summary}</p></div>
    {view !== 'reviews' && <div className="list-tools">
      <label className="search-field"><Search size={17} /><input aria-label={`Search ${title.toLowerCase()}`} placeholder={filterSessions ? 'Search titles and messages…' : 'Search…'} value={query} maxLength={160} onChange={event => { setSearchError(''); setQuery(event.target.value) }} /></label>
      {(view === 'project' || view === 'history') && <label className="archive-toggle"><input type="checkbox" checked={includeArchived} onChange={event => setIncludeArchived(event.target.checked)} /> Show archived</label>}
    </div>}
    {(view === 'history' || view === 'project') && <div className="list-section">
      <h2>Sessions</h2>
      {searchError && <p className="notice error" role="alert">{searchError}</p>}
      {sessions.length ? sessions.map(session => <SessionItem key={session.id} session={session} open={openSession} />) : <p className="empty-line">No matching sessions.</p>}
    </div>}
    {(view === 'library' || view === 'project') && <>
      <div className="list-section">
        <div className="list-heading"><h2>Study materials</h2><label className="button small upload-button"><Plus size={15} /> Add files<input type="file" multiple accept={studyFileAccept} onChange={event => { upload(Array.from(event.target.files ?? [])); event.target.value = '' }} /></label></div>
        {materials.length ? materials.map(material => <button className="library-row" key={material.id} onClick={() => openMaterial(material)}><FileText size={19} /><span><strong>{material.name}</strong><small>{formatDate(material.createdAt)}</small></span><ArrowUpRight size={16} /></button>) : <p className="empty-line">Add a PDF, image, Word document, PowerPoint, or text file.</p>}
      </div>
      <div className="list-section">
        <div className="list-heading"><h2>Decks and roadmaps</h2><label className="button small upload-button"><Plus size={15} /> Import TSV deck<input type="file" aria-label="Import TSV flashcard deck" accept=".tsv,text/tab-separated-values" onChange={event => { const file = event.target.files?.[0]; if (file) importDeck(file); event.target.value = '' }} /></label></div>
        {decks.length ? decks.map(artifact => <button className="library-row" key={artifact.id} onClick={() => openArtifact(artifact)}>{artifact.component.type === 'flashcards' ? <Layers size={19} /> : <Map size={19} />}<span><strong>{artifact.component.title}</strong><small>{artifact.component.type === 'flashcards' ? 'Flashcard deck' : 'Learning roadmap'}</small></span><ArrowUpRight size={16} /></button>) : <p className="empty-line">Cards and roadmaps you generate appear here.</p>}
      </div>
      <div className="list-section">
        <div className="list-heading"><h2>Study notes</h2><button className="button small" onClick={() => openNote()}><Plus size={15} /> New note</button></div>
        {notes.length ? notes.map(note => <button className="library-row" key={note.id} onClick={() => openNote(note)}><NotebookPen size={19} /><span><strong>{note.title}</strong><small>{formatDate(note.updatedAt)}</small></span><ArrowUpRight size={16} /></button>) : <p className="empty-line">Save the explanations and ideas you want to come back to.</p>}
      </div>
      {view === 'library' && !query && <div className="list-section"><h2>Interactive example</h2><button className="library-row" onClick={openExample}><LineChart size={19} /><span><strong>Velocity over time</strong><small>Adjust acceleration and see how the graph changes.</small></span><ArrowUpRight size={16} /></button></div>}
    </>}
    {view === 'reviews' && <>
      {dueRetention.length > 0 && <div className="list-section"><h2>Due retention checks</h2>
        {dueRetention.map(concept => <button type="button" className="library-row" key={concept.id} onClick={() => checkRetention(concept)}>
          <CalendarClock size={19} /><span><strong>Check retention for {concept.concept}</strong>{concept.projectId && <small>{data.projects.find(project => project.id === concept.projectId)?.title}</small>}</span><ArrowUpRight size={16} />
        </button>)}
      </div>}
      <div className="list-section"><h2>Due cards</h2>
        {dueCards.length ? dueCards.map(({ artifact, card, index }) => <button className="library-row" key={`${artifact.id}:${index}`} onClick={() => openArtifact(artifact, index)}><Clock3 size={19} /><span><strong>{card.front}</strong><small>{artifact.component.title}</small></span><ArrowUpRight size={16} /></button>) : <p className="empty-line">You’re caught up. New and due cards will appear here.</p>}
      </div>
      <div className="list-section"><h2>Knowledge progress</h2>
        {data.knowledge.length ? data.knowledge.map(concept => <button type="button" className="library-row knowledge-row" key={concept.id} onClick={() => openKnowledge(concept)}>
          <Sparkles size={19} /><span><strong>{concept.concept}</strong><small>{[
            concept.masteryStatus && masteryStatusLabels[concept.masteryStatus],
            concept.misconception || `${concept.evidenceCount} assessment${concept.evidenceCount !== 1 ? 's' : ''}`,
          ].filter(Boolean).join(' · ')}</small></span><span className="knowledge-score">{Math.round(concept.mastery)}%</span>
          <progress value={concept.mastery} max={100} aria-label={`${concept.concept} estimated mastery`} /><ArrowUpRight size={16} />
        </button>) : <p className="empty-line">Complete an assessment to start tracking what you know.</p>}
      </div>
    </>}
  </section>
}

function SessionItem({ session, open }: { session: Session; open: (id: string) => void }) {
  const Icon = modeInfo[session.mode]?.icon ?? BookOpen
  return <button className="library-row" onClick={() => open(session.id)}><Icon size={19} /><span><strong>{session.title}</strong><small>{modeInfo[session.mode]?.label} · {formatDate(session.updatedAt)}{session.archived ? ' · Archived' : ''}</small></span><ArrowUpRight size={16} /></button>
}
