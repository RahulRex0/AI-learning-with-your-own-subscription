import { BookOpen, BrainCircuit, Code2, FlaskConical, HeartPulse, Layers, Map as MapIcon, Target } from 'lucide-react'
import type { Mode } from '../shared/protocol'
import type { Knowledge, Workspace } from './api'

export const modeInfo = {
  adaptive: { label: 'Adaptive Study', icon: BrainCircuit, heading: 'What would you like to master?', description: 'Start with a goal or a question. Your tutor will find the right place to begin.', placeholder: 'Tell me what you want to learn…' },
  personal: { label: 'Personal Study', icon: BookOpen, heading: 'What would you like to learn?', description: 'Get an explanation, work through an example, or think it through with your tutor.', placeholder: 'Ask a question or name a topic…' },
  flashcards: { label: 'Flashcards', icon: Layers, heading: 'What would you like to revise?', description: 'Turn a topic or your study materials into cards you can review over time.', placeholder: 'Enter a topic for your flashcards…' },
  plan: { label: 'Plan', icon: MapIcon, heading: 'What is your learning goal?', description: 'Build a roadmap around your starting point, pace, and goals.', placeholder: 'Describe a goal and your available study time…' },
  quiz: { label: 'Quiz', icon: Target, heading: 'What should we test?', description: 'Work through one question at a time, with hints and feedback along the way.', placeholder: 'Choose a topic to be quizzed on…' },
}

export const modeOrder: Mode[] = ['adaptive', 'personal', 'flashcards', 'plan', 'quiz']

export const starters = [
  { label: 'Cardiac physiology', subtitle: 'Medicine', icon: HeartPulse, color: 'rose', prompt: 'Teach me cardiovascular physiology. Start by assessing what I know about cardiac output.' },
  { label: 'Learn Python', subtitle: 'Programming', icon: Code2, color: 'purple', prompt: 'Help me learn Python from the beginning. Start with a short practical exercise.' },
  { label: 'Newton’s laws', subtitle: 'Physics', icon: FlaskConical, color: 'green', prompt: 'Explain acceleration and show me how it relates to Newton’s laws.' },
]

export const physicsExample = {
  id: 'example-velocity',
  data: { type: 'simulation' as const, kind: 'velocity' as const, title: 'Velocity over time', description: 'Adjust initial velocity and acceleration. The line’s slope shows how quickly velocity changes.' },
}

export const tones = ['#8056c9', '#518d78', '#c16f85', '#507ab5', '#ac782e']

export function formatDate(value: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(value))
}

export const masteryStatusLabels = {
  unassessed: 'Awaiting assessment',
  practicing: 'Practicing',
  provisional: 'Provisional mastery',
  verified: 'Verified mastery',
} satisfies Record<NonNullable<Knowledge['masteryStatus']>, string>

export const teachingCheckLabels = {
  diagnostic: 'Starting check', practice: 'Practice check', transfer: 'Application check', delayed: 'Retention check',
}

export type TeachingCheckPurpose = keyof typeof teachingCheckLabels

function retentionCheckTime(concept: Knowledge) {
  return (concept.masteryStatus === 'provisional' || concept.masteryStatus === 'verified')
    && concept.verificationDueAt ? Date.parse(concept.verificationDueAt) : NaN
}

export function retentionCheckDue(concept: Knowledge, now = Date.now()) {
  return retentionCheckTime(concept) <= now
}

export function dueRetentionChecks(data: Workspace | undefined, now: number) {
  return data?.settings.memoryEnabled ? data.knowledge.filter(concept => retentionCheckDue(concept, now)) : []
}

export function nextRetentionCheckTime(data: Workspace | undefined, now: number) {
  return data?.settings.memoryEnabled ? data.knowledge.reduce((earliest, concept) => {
    const scheduled = retentionCheckTime(concept)
    return scheduled > now ? Math.min(earliest, scheduled) : earliest
  }, Infinity) : Infinity
}

export function cardReviewSchedule(data: Workspace | undefined, now: number) {
  let nextReviewAt = Infinity
  if (!data) return { due: [], nextReviewAt }
  const scheduled = new Map(data.reviews.map(review => [`${review.artifactId}:${review.cardIndex}`, Date.parse(review.dueAt)]))
  const temporary = new Set(data.sessions.filter(session => session.temporary).map(session => session.id))
  const due = data.artifacts.flatMap(artifact => artifact.component.type === 'flashcards' && !temporary.has(artifact.sessionId)
    ? artifact.component.cards.flatMap((card, index) => {
      const dueAt = scheduled.get(`${artifact.id}:${index}`) ?? 0
      if (dueAt <= now) return [{ artifact, card, index }]
      if (dueAt < nextReviewAt) nextReviewAt = dueAt
      return []
    })
    : [])
  return { due, nextReviewAt }
}
