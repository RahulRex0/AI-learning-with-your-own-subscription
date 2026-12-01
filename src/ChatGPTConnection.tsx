import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import { ChatGPTApprovalDialog, chatGPTUsage } from './ChatGPTApprovalDialog'
export { chatGPTUsage } from './ChatGPTApprovalDialog'

interface Connection {
  id: string
  name?: string
  email?: string
  planEnabled?: boolean
  needsSignIn?: boolean
  contextApproved?: boolean
  revocationPending?: boolean
  models: { id: string; name: string }[]
}

interface PlanStatus {
  available: boolean
  connection?: Connection
  connections?: Connection[]
  pending?: boolean
  error?: string
}

export function ChatGPTConnection({ onChanged, userId }: {
  onChanged: (model?: string) => Promise<void>; userId: string
}) {
  const [status, setStatus] = useState<PlanStatus>()
  const [checking, setChecking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [authorizationUrl, setAuthorizationUrl] = useState('')
  const [approvalConnectionId, setApprovalConnectionId] = useState<string>()
  const [error, setError] = useState('')
  const changed = useRef(onChanged)
  useEffect(() => { changed.current = onChanged }, [onChanged])

  useEffect(() => {
    let active = true
    api<PlanStatus>('/siwc').then(result => {
      if (active) { setStatus(result); setChecking(Boolean(result.pending)) }
    }).catch((cause: Error) => { if (active) setError(cause.message) })
    return () => { active = false }
  }, [userId])

  useEffect(() => {
    if (!checking) return
    let active = true
    const deadline = Date.now() + 5 * 60_000
    let timer: number
    async function poll() {
      try {
        const result = await api<PlanStatus>('/siwc')
        if (!active) return
        setStatus(result)
        if (result.pending && Date.now() < deadline) {
          timer = window.setTimeout(() => void poll(), 1500)
          return
        }
        setAuthorizationUrl('')
        if (result.error || result.pending) {
          setChecking(false)
          setError(result.error ?? 'Sign-in timed out. Try connecting again.')
          return
        }
        const connection = result.connection
        try {
          await changed.current(connection?.models[0]?.id)
        } finally {
          if (active) {
            setChecking(false)
            if (connection?.planEnabled && !connection.needsSignIn && !connection.contextApproved) setApprovalConnectionId(connection.id)
          }
        }
      } catch (cause) {
        if (active) { setChecking(false); setError((cause as Error).message) }
      }
    }
    timer = window.setTimeout(() => void poll(), 900)
    return () => { active = false; window.clearTimeout(timer) }
  }, [checking, userId])

  async function connect(newConnection = false) {
    const popup = window.open('about:blank', '_blank')
    if (popup) popup.opener = null
    setBusy(true)
    setError('')
    setAuthorizationUrl('')
    try {
      const { authorizationUrl: url } = await api<{ authorizationUrl: string }>('/siwc/start', 'POST',
        newConnection ? { newConnection: true } : { connectionId: status?.connection?.id })
      if (new URL(url).origin !== 'https://auth.openai.com') throw new Error('The sign-in address could not be verified.')
      if (popup && !popup.closed) popup.location.replace(url)
      else setAuthorizationUrl(url)
      setChecking(true)
    } catch (cause) {
      popup?.close()
      setError((cause as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function update(path: string, method: string, body?: unknown) {
    setBusy(true)
    setError('')
    try {
      const result = await api<{ revoked?: boolean } | undefined>(path, method, body)
      const next = await api<PlanStatus>('/siwc')
      setStatus(next)
      await changed.current(path === '/siwc/select' && !next.connection?.needsSignIn ? next.connection?.models[0]?.id : undefined)
      if (result?.revoked === false) {
        setError('Study AI disabled this connection locally, but ChatGPT did not confirm revocation. Retry, or revoke Study AI access in ChatGPT settings.')
      }
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (status && !status.available) return <p className="settings-footnote">ChatGPT plan connection is available on configured local installations.</p>
  if (!status && !error) return null
  const connection = status?.connection
  const connected = connection?.planEnabled && !connection.needsSignIn
  const revocationPending = connection?.revocationPending === true
  const switching = busy || checking

  return <section className="plan-settings" aria-label="ChatGPT plan">
    <h3>Use your ChatGPT plan</h3>
    <p className="field-help">Eligible requests use your ChatGPT plan or credits. Study AI is free.</p>
    {status && (status.connections?.length ?? 0) > 1 && <label className="plan-account-picker">Saved account
      <select aria-label="Saved ChatGPT account" disabled={switching} value={connection?.id ?? ''} onChange={event => void update('/siwc/select', 'POST', { connectionId: event.target.value })}>
        {!connection && <option value="" disabled>Choose an account</option>}
        {status.connections?.map(account => <option key={account.id} value={account.id}>{account.email ?? account.name ?? 'ChatGPT account'}{account.revocationPending ? ' (disconnect pending)' : ''}</option>)}
      </select>
    </label>}
    {connected && <p className="field-help">Connected as {connection.email ?? connection.name ?? 'ChatGPT account'}.</p>}
    {revocationPending && <p className="field-help">Study AI cannot use this connection. ChatGPT has not confirmed revocation; retry below or revoke Study AI access in ChatGPT settings.</p>}
    {connected && <p className="field-help" aria-live="polite">{connection.contextApproved
      ? 'Study requests are allowed for this connection. Select and save a ChatGPT model below to use it.'
      : 'Approve study requests to use this connection in conversations.'}</p>}
    <div className="plan-actions">
      {status?.available && !connected && !revocationPending && <button type="button" className="button chatgpt-continue" data-oai-siwc-button="" disabled={switching} onClick={() => void connect()}>
        Continue with ChatGPT
      </button>}
      {status?.available && revocationPending && <button className="button" type="button" disabled={switching} onClick={() => void update('/siwc', 'DELETE')}>Retry disconnect</button>}
      {status?.available && connected && <>
        {connection.contextApproved
          ? <button className="button" type="button" disabled={switching} onClick={() => void update('/siwc/approval', 'POST', { connectionId: connection.id, approved: false })}>Pause study requests</button>
          : <button className="button primary" type="button" disabled={switching} onClick={() => setApprovalConnectionId(connection.id)}>Allow study requests</button>}
        <button className="button" type="button" disabled={switching} onClick={() => void connect(true)}>Add another account</button>
        <button className="button" type="button" disabled={switching} onClick={() => void update('/siwc', 'DELETE')}>Disconnect</button>
      </>}
      <a className="button quiet" href={chatGPTUsage} target="_blank" rel="noopener noreferrer">Manage usage</a>
    </div>
    {checking && <div className="plan-actions">
      <span className="microcopy" role="status">Waiting for ChatGPT sign-in to finish.</span>
      <button className="button quiet" type="button" disabled={busy} onClick={() => {
        setChecking(false)
        setAuthorizationUrl('')
        void update('/siwc/cancel', 'POST')
      }}>Cancel sign-in</button>
    </div>}
    {authorizationUrl && <a className="button" href={authorizationUrl} target="_blank" rel="noopener noreferrer" data-oai-siwc-button="">Continue with ChatGPT</a>}
    {error && <p className="notice error" role="alert">{error}</p>}
    {connected && approvalConnectionId === connection.id && <ChatGPTApprovalDialog
      key={connection.id}
      connectionId={connection.id}
      onClose={() => setApprovalConnectionId(undefined)}
      onApproved={async () => {
        const next = await api<PlanStatus>('/siwc')
        setStatus(next)
        await changed.current()
      }}
    />}
  </section>
}
