import { useState } from 'react'
import { api } from './api'
import { Dialog } from './Dialog'

export const chatGPTUsage = 'https://chatgpt.com/settings/usage'
export const chatGPTStudyContext = {
  sharing: 'When you send a message using your connected ChatGPT plan, Study AI may share it with OpenAI along with relevant conversation history, learning memory, and study materials.',
  futureRequests: 'This approval applies to future requests using this connection. You can pause study requests or disconnect at any time in Settings under AI providers.',
}

export function ChatGPTApprovalDialog({ connectionId, onClose, onApproved }: {
  connectionId: string
  onClose: () => void
  onApproved: () => void | Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function approve() {
    setBusy(true)
    setError('')
    try {
      await api('/siwc/approval', 'POST', { connectionId, approved: true })
      await onApproved()
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save ChatGPT approval. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return <Dialog title="Allow ChatGPT study requests" onClose={onClose} closeDisabled={busy}>
    <div className="fields">
      <p>{chatGPTStudyContext.sharing}</p>
      <p className="field-help">{chatGPTStudyContext.futureRequests}</p>
      <p className="field-help plan-usage">
        Eligible requests use your ChatGPT plan or credits.
        <a href={chatGPTUsage} target="_blank" rel="noopener noreferrer">Manage usage</a>
      </p>
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="button" type="button" autoFocus disabled={busy} onClick={onClose}>Cancel</button>
        <button className="button primary" type="button" disabled={busy} onClick={() => void approve()}>{busy ? 'Saving…' : 'Allow and continue'}</button>
      </div>
    </div>
  </Dialog>
}
