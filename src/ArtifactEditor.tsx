import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { useRef, useState, type FormEvent } from 'react'
import type { ArtifactEdit } from '../shared/artifact-edit'
import type { Component } from '../shared/protocol'

type EditableArtifact = Extract<Component, { type: 'flashcards' | 'roadmap' }>

type EditorRow = {
  key: number
  originalIndex?: number
  prompt: string
  detail: string
  concept: string
  prerequisites?: string
  minutes?: string
}

interface EditorProps {
  data: EditableArtifact
  revision: number
  onSave: (edit: ArtifactEdit) => Promise<void>
  onClose: () => void
}

export function ArtifactEditor({ data, revision, onSave, onClose }: EditorProps) {
  const deck = data.type === 'flashcards'
  const name = deck ? 'deck' : 'roadmap'
  const item = deck ? 'card' : 'milestone'
  const [title, setTitle] = useState(data.title)
  const [baseRevision] = useState(revision)
  const [rows, setRows] = useState<EditorRow[]>(() => data.type === 'flashcards'
    ? data.cards.map(({ front, back, concept }, key) => ({ key, originalIndex: key, prompt: front, detail: back, concept: concept ?? '' }))
    : data.steps.map(({ title, description, concept, prerequisites, minutes }, key) => ({
      key, originalIndex: key, prompt: title, detail: description, concept: concept ?? '',
      prerequisites: prerequisites?.join('\n') ?? '', minutes: minutes?.toString() ?? '',
    })))
  const nextKey = useRef(rows.length)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  function update(key: number, change: Partial<EditorRow>) {
    setRows(previous => previous.map(row => row.key === key ? { ...row, ...change } : row))
  }

  function move(index: number, offset: number) {
    setRows(previous => {
      const updated = [...previous]
      const other = index + offset
      const row = updated[index]
      updated[index] = updated[other]
      updated[other] = row
      return updated
    })
  }

  function append() {
    const key = nextKey.current++
    setRows(previous => [...previous, { key, prompt: '', detail: '', concept: '' }])
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    setError('')
    setPending(true)
    const editBase = { title, revision: baseRevision }
    try {
      await onSave(deck ? {
        ...editBase,
        type: 'flashcards',
        cards: rows.map(row => ({ originalIndex: row.originalIndex, front: row.prompt, back: row.detail, concept: row.concept.trim() || undefined })),
      } : {
        ...editBase,
        type: 'roadmap',
        steps: rows.map(row => {
          const prerequisites = row.prerequisites?.split('\n').map(value => value.trim()).filter(Boolean)
          return {
            originalIndex: row.originalIndex,
            title: row.prompt,
            description: row.detail,
            concept: row.concept.trim() || undefined,
            prerequisites: prerequisites?.length ? prerequisites : undefined,
            minutes: row.minutes ? Number(row.minutes) : undefined,
          }
        }),
      })
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : `Could not save the ${name}.`)
    } finally {
      setPending(false)
    }
  }

  return (
    <form className="lw-editor" onSubmit={event => void save(event)}>
      <fieldset className="lw-editor-fields" disabled={pending}>
        <legend>Edit {name}</legend>
        <label>{deck ? 'Deck title' : 'Roadmap title'}<input autoFocus required maxLength={140} value={title} onChange={event => setTitle(event.target.value)} /></label>
        <p className="lw-caption">{deck ? 'Unchanged cards keep their review history. Editing a card resets its review schedule.' : 'Renaming or reordering milestones keeps their completion status.'}</p>
        <ol className="lw-editor-list">
          {rows.map((row, index) => (
            <li className="lw-editor-item" key={row.key}>
              <fieldset className="lw-editor-fields">
                <legend>{deck ? 'Card' : 'Milestone'} {index + 1}</legend>
                <div className="lw-editor-reorder">
                  <button type="button" className="lw-icon-button lw-bordered" title="Move up" aria-label={`Move ${item} ${index + 1} up`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={16} /></button>
                  <button type="button" className="lw-icon-button lw-bordered" title="Move down" aria-label={`Move ${item} ${index + 1} down`} disabled={index === rows.length - 1} onClick={() => move(index, 1)}><ArrowDown size={16} /></button>
                  <button type="button" className="lw-icon-button lw-bordered" title="Remove" aria-label={`Remove ${item} ${index + 1}`} disabled={rows.length === 1} onClick={() => setRows(previous => previous.filter(entry => entry.key !== row.key))}><Trash2 size={15} /></button>
                </div>
                <label>{deck ? 'Front' : 'Milestone title'}
                  {deck ? <textarea required rows={2} maxLength={1800} value={row.prompt} onChange={event => update(row.key, { prompt: event.target.value })} />
                    : <input required maxLength={140} value={row.prompt} onChange={event => update(row.key, { prompt: event.target.value })} />}
                </label>
                <label>{deck ? 'Back' : 'Description'}<textarea required rows={2} maxLength={1800} value={row.detail} onChange={event => update(row.key, { detail: event.target.value })} /></label>
                <label>Concept (optional)<input maxLength={140} value={row.concept} onChange={event => update(row.key, { concept: event.target.value })} /></label>
                {!deck && <>
                  <label>Prerequisites (one per line)<textarea rows={2} maxLength={1127} value={row.prerequisites ?? ''} onChange={event => update(row.key, { prerequisites: event.target.value })} /></label>
                  <label>Estimated minutes (optional)<input type="number" min={1} max={10080} value={row.minutes ?? ''} onChange={event => update(row.key, { minutes: event.target.value })} /></label>
                </>}
              </fieldset>
            </li>
          ))}
        </ol>
        <button type="button" className="lw-secondary" disabled={rows.length >= 24} onClick={append}><Plus size={16} /> Add {item}</button>
      </fieldset>
      {error && <p className="lw-feedback lw-wrong" role="alert">{error}</p>}
      <div className="lw-action-wrap">
        <button type="submit" className="lw-primary" disabled={pending}>{pending ? 'Saving…' : 'Save changes'}</button>
        <button type="button" className="lw-secondary" disabled={pending} onClick={onClose}>Cancel</button>
      </div>
    </form>
  )
}
