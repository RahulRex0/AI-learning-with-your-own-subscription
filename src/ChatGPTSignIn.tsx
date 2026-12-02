import { useEffect, useEffectEvent, useId, useRef, useState } from 'react'
import { api, HttpResponseError } from './api'
import { chatGPTStudyContext } from './ChatGPTApprovalDialog'

type SignInStatus = { pending: boolean; ready: boolean; linking?: boolean; error?: string }
type SignInPhase = 'idle' | 'starting' | 'waiting' | 'finishing' | 'confirming' | 'transferring' | 'canceling'
const signInPath = '/auth/chatgpt'

export function ChatGPTSignIn({ disabled, intent = 'sign-in', onBusyChange, onIdentity }: {
  disabled: boolean
  intent?: 'sign-in' | 'link'
  onBusyChange: (busy: boolean) => void
  onIdentity: () => void | Promise<void>
}) {
  const [available, setAvailable] = useState(false)
  const [phase, setPhase] = useState<SignInPhase>('idle')
  const [authorizationUrl, setAuthorizationUrl] = useState('')
  const [error, setError] = useState('')
  const [approveStudyContext, setApproveStudyContext] = useState(true)
  const popup = useRef<Window | null>(null)
  const pollRequest = useRef<AbortController | null>(null)
  const checking = phase === 'waiting' || phase === 'finishing'
  const busy = phase !== 'idle'
  const linking = intent === 'link'
  const helpId = useId()
  const studyContextId = useId()
  const studyContextHelpId = useId()
  const identityChanged = useEffectEvent(onIdentity)

  useEffect(() => {
    onBusyChange(busy)
    return () => onBusyChange(false)
  }, [busy, onBusyChange])

  useEffect(() => {
    if (window.location.protocol !== 'http:' || window.location.hostname !== '127.0.0.1') return
    const request = new AbortController()
    const { signal } = request
    async function initialize() {
      const config = await api<{ available: boolean }>(signInPath, 'GET', undefined, signal).catch(() => null)
      if (signal.aborted || !config?.available) return
      try {
        const status = await api<SignInStatus>(signInPath + '/status', 'GET', undefined, signal)
        if (!signal.aborted && Boolean(status.linking) === linking) {
          if (status.pending || status.ready) setPhase('waiting')
          else if (status.error) setError(status.error)
        }
      } catch {
        // A fresh attempt can still be started if the previous status could not be loaded.
      }
      if (!signal.aborted) setAvailable(true)
    }
    void initialize()
    return () => request.abort()
  }, [linking])

  useEffect(() => {
    if (!checking) return
    const request = new AbortController()
    pollRequest.current = request
    const { signal } = request
    const deadline = Date.now() + 5 * 60_000
    let timer: number

    async function poll() {
      let confirmTransfer = false
      try {
        const status = await api<SignInStatus>(signInPath + '/status', 'GET', undefined, signal)
        if (signal.aborted) return
        if (Boolean(status.linking) !== linking) throw new Error('ChatGPT sign-in ended. Try again.')
        if (status.error) throw new Error(status.error)
        if (status.ready) {
          setPhase('finishing')
          await api<void>(signInPath + '/finish', 'POST', {}, signal)
          if (!signal.aborted) {
            popup.current?.close()
            popup.current = null
            await identityChanged()
          }
        } else if (status.pending && Date.now() < deadline) {
          timer = window.setTimeout(() => void poll(), 1000)
          return
        } else {
          throw new Error('ChatGPT sign-in ended. Try again.')
        }
      } catch (cause) {
        if (signal.aborted) return
        confirmTransfer = linking && cause instanceof HttpResponseError && cause.status === 409 && cause.code === 'chatgpt_empty_workspace'
        if (!confirmTransfer) setError((cause as Error).message)
      }
      if (!signal.aborted) {
        popup.current?.close()
        popup.current = null
        setAuthorizationUrl('')
        setPhase(confirmTransfer ? 'confirming' : 'idle')
      }
    }

    void poll()
    return () => {
      request.abort()
      window.clearTimeout(timer)
      if (pollRequest.current === request) pollRequest.current = null
    }
  }, [checking, linking])

  async function start() {
    setError('')
    setPhase('starting')
    let opened: Window | null = null
    try {
      opened = window.open('about:blank', '_blank')
      if (opened) opened.opener = null
    } catch {
      opened?.close()
      opened = null
    }
    popup.current = opened
    try {
      const options = linking ? { link: true } : approveStudyContext ? { approveStudyContext: true } : {}
      const { authorizationUrl: url } = await api<{ authorizationUrl: string }>(signInPath + '/start', 'POST', options)
      const authorization = URL.canParse(url) ? new URL(url) : undefined
      if (authorization?.origin !== 'https://auth.openai.com') {
        await api<void>(signInPath + '/cancel', 'POST', {}).catch(() => undefined)
        throw new Error('The ChatGPT sign-in address could not be verified.')
      }
      try {
        if (opened && !opened.closed) opened.location.replace(authorization.href)
        else setAuthorizationUrl(authorization.href)
      } catch {
        opened?.close()
        setAuthorizationUrl(authorization.href)
      }
      setPhase('waiting')
    } catch (cause) {
      opened?.close()
      popup.current = null
      setError((cause as Error).message)
      setPhase('idle')
    }
  }

  async function cancel() {
    pollRequest.current?.abort()
    setPhase('canceling')
    setError('')
    try {
      await api<void>(signInPath + '/cancel', 'POST', {})
      popup.current?.close()
      popup.current = null
      setAuthorizationUrl('')
      setPhase('idle')
    } catch (cause) {
      setError((cause as Error).message)
      setPhase(phase)
    }
  }

  async function transfer() {
    setPhase('transferring')
    setError('')
    try {
      await api<void>(signInPath + '/finish', 'POST', { transfer: true })
      await onIdentity()
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setPhase('idle')
    }
  }

  if (!available) return null
  return <section className={linking ? 'chatgpt-account-link' : 'chatgpt-sign-in'} aria-label="ChatGPT sign-in">
    <p id={helpId} className="field-help">{linking
      ? 'Use ChatGPT to sign in to this Study AI account.'
      : 'Sign in and make your eligible ChatGPT plan the default for study.'}</p>
    {!linking && <div className="chatgpt-study-consent">
      <input id={studyContextId} type="checkbox" checked={approveStudyContext} disabled={disabled || busy}
        aria-describedby={studyContextHelpId} onChange={event => setApproveStudyContext(event.currentTarget.checked)} />
      <label htmlFor={studyContextId}>Allow ChatGPT study requests</label>
      <p id={studyContextHelpId} className="field-help">{chatGPTStudyContext.sharing} {chatGPTStudyContext.futureRequests}</p>
    </div>}
    <button className="button chatgpt-continue" type="button" data-oai-siwc-button="" disabled={disabled || busy}
      aria-describedby={helpId} onClick={() => void start()}>{linking ? 'Link ChatGPT sign-in' : 'Continue with ChatGPT'}</button>
    {authorizationUrl && phase === 'waiting' &&
      <a className="button" href={authorizationUrl} target="_blank" rel="noopener noreferrer" data-oai-siwc-button="">Open ChatGPT sign-in</a>}
    {phase === 'waiting' && <div className="plan-actions">
      <span className="microcopy" role="status">Waiting for ChatGPT sign-in.</span>
      <button className="button quiet" type="button" onClick={() => void cancel()}>Cancel sign-in</button>
    </div>}
    {(phase === 'confirming' || phase === 'transferring') && <div className="notice">
      <p role="status">Moving ChatGPT sign-in closes the separate empty Study AI workspace and links ChatGPT to this workspace.</p>
      <div className="plan-actions">
        <button className="button quiet" type="button" disabled={phase === 'transferring'} onClick={() => void cancel()}>Cancel linking</button>
        <button className="button primary" type="button" disabled={phase === 'transferring'} onClick={() => void transfer()}>Move ChatGPT sign-in</button>
      </div>
    </div>}
    {phase === 'finishing' && <span className="microcopy" role="status">{linking ? 'Linking ChatGPT sign-in.' : 'Signing in to Study AI.'}</span>}
    {error && <p className="notice error" role="alert">{error}</p>}
  </section>
}
