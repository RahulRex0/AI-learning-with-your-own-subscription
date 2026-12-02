import { useState, type FormEvent } from 'react'
import { api } from './api'
import { ChatGPTSignIn } from './ChatGPTSignIn'

export function AccountForm({ guest = false, allowGuest = false, allowChatGPT = false, disabled = false, onBusyChange, onIdentity }: {
  guest?: boolean
  allowGuest?: boolean
  allowChatGPT?: boolean
  disabled?: boolean
  onBusyChange?: (busy: boolean) => void
  onIdentity: () => void | Promise<void>
}) {
  const [register, setRegister] = useState(guest)
  const [busy, setBusy] = useState(false)
  const [chatGPTBusy, setChatGPTBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const switching = busy || chatGPTBusy || disabled

  async function authenticate(task: () => Promise<unknown>, success = '') {
    setBusy(true)
    onBusyChange?.(true)
    setError('')
    setMessage('')
    try {
      await task()
      await onIdentity()
      setMessage(success)
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusy(false)
      onBusyChange?.(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (switching) return
    const form = new FormData(event.currentTarget)
    const name = form.get('name')
    void authenticate(() => api(`/auth/${register ? 'register' : 'login'}`, 'POST', {
      email: form.get('email'), password: form.get('password'), ...(name ? { name } : {}),
    }), register ? 'Your account is ready.' : 'Signed in.')
  }

  return <>
    {allowChatGPT && <ChatGPTSignIn disabled={busy || disabled} onBusyChange={setChatGPTBusy} onIdentity={onIdentity} />}
    <form className="fields" onSubmit={submit}>
      {guest && <p className="field-help">Create an account to keep this guest workspace after it expires or open it on another device.</p>}
      {register && <label>Name <input name="name" autoComplete="name" maxLength={60} required /></label>}
      <label>Email <input type="email" name="email" autoComplete="email" required /></label>
      <label>Password <input type="password" name="password" minLength={10} maxLength={200} autoComplete={register ? 'new-password' : 'current-password'} required /></label>
      <div className="dialog-actions">
        {allowGuest && <button className="button" type="button" disabled={switching}
          onClick={() => void authenticate(() => api('/auth/guest', 'POST', {}))}>Continue as guest</button>}
        <button type="button" className="button quiet" disabled={switching} onClick={() => { setRegister(!register); setError(''); setMessage('') }}>
          {register ? 'I already have an account' : 'Create an account'}
        </button>
        <button className="button primary" type="submit" disabled={switching}>{register ? 'Create account' : 'Sign in'}</button>
      </div>
      {error && <p className="notice error" role="alert">{error}</p>}
      {message && <p className="notice" role="status">{message}</p>}
    </form>
  </>
}
