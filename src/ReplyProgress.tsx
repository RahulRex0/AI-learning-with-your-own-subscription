import { useEffect, useState } from 'react'
import type { Mode } from '../shared/protocol'

export type ReplyPhase = 'preparing' | 'uploading' | 'waiting' | 'recovering' | 'stopping'

const preparingLabels: Record<Mode, string> = {
  adaptive: 'Preparing your reply…',
  personal: 'Preparing your reply…',
  flashcards: 'Preparing your flashcards…',
  plan: 'Preparing your study plan…',
  quiz: 'Preparing your quiz…',
}

const phaseLabels: Partial<Record<ReplyPhase, string>> = {
  uploading: 'Uploading study materials…',
  recovering: 'Checking for your reply…',
  stopping: 'Stopping the reply…',
}

export function ReplyProgress({ phase, mode, streaming, hasReasoning }: {
  phase: ReplyPhase; mode: Mode; streaming: boolean; hasReasoning: boolean
}) {
  const [longWait, setLongWait] = useState(false)
  const waiting = phase === 'waiting' && !streaming && !hasReasoning
  const label = phaseLabels[phase] ?? (streaming ? 'Writing your reply…' : preparingLabels[mode])

  useEffect(() => {
    if (!waiting) return
    const timer = window.setTimeout(() => setLongWait(true), 8_000)
    return () => window.clearTimeout(timer)
  }, [waiting])

  return <div className="reply-progress" role="status" aria-atomic="true">
    <span className="reply-progress-dots" aria-hidden="true"><span /><span /><span /></span>
    <span className="reply-progress-copy">
      <span>{label}</span>
      {waiting && longWait && <span className="reply-progress-detail">Still waiting for a reply.</span>}
    </span>
  </div>
}
