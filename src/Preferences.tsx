import { useState, type FormEvent } from 'react'
import { ChevronDown, Download, KeyRound, LogOut, RefreshCw, Server, Shield, Trash2 } from 'lucide-react'
import { standardReasoningEfforts, type CredentialSource, type ProviderSelection, type ReasoningEffort } from '../shared/protocol'
import { api, type Settings, type Workspace } from './api'
import { modeInfo, modeOrder } from './study'
import { ChatGPTConnection } from './ChatGPTConnection'
import { ReasoningEffortOptions } from './ReasoningEffortOptions'

export type PreferencesTab = 'provider' | 'study' | 'account'

interface Props {
  tab: PreferencesTab
  onTab: (tab: PreferencesTab) => void
  data: Workspace
  selection: ProviderSelection | undefined
  onSelection: (selection: ProviderSelection) => void
  onSettings: (settings: Settings) => void
  onIdentity: () => Promise<void>
  onDataChange: () => Promise<Workspace>
}

export function Preferences({ tab, onTab, data, selection, onSelection, onSettings, onIdentity, onDataChange }: Props) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [register, setRegister] = useState(true)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmMemory, setConfirmMemory] = useState(false)
  const [draft, setDraft] = useState(selection)
  const [discovered, setDiscovered] = useState<{ providerId: string; models: string[] }>()
  const provider = data.providers.find(item => item.id === draft?.id)
  const credentialSource: CredentialSource | undefined = provider?.acceptsUserKey
    ? (provider.enabled && draft?.credentialSource === 'instance' ? 'instance' : 'user')
    : undefined
  const canRefreshModels = credentialSource === 'user' ? Boolean(draft?.apiKey?.trim()) : provider?.enabled
  const modelOptions = provider && discovered?.providerId === provider.id ? discovered.models : provider?.models ?? []
  const modelCapabilities = draft && provider && (
    provider.modelCapabilities?.[draft.model] ?? (provider.id !== 'chatgpt' || provider.defaultModel === draft.model ? provider.capabilities : undefined)
  )
  const effortOptions: readonly ReasoningEffort[] | undefined = modelCapabilities?.reasoningEffort
    ? (provider?.id === 'chatgpt' ? modelCapabilities.reasoningEfforts : standardReasoningEfforts)
    : undefined
  const chosenEffort = draft?.reasoningEffort && effortOptions?.includes(draft.reasoningEffort) ? draft.reasoningEffort : undefined

  async function action(task: () => Promise<void>, success = '') {
    setBusy(true)
    setError('')
    setMessage('')
    try { await task(); setMessage(success) }
    catch (cause) { setError((cause as Error).message) }
    finally { setBusy(false) }
  }

  function updateSettings(update: Partial<Settings>) {
    return api<Settings>('/settings', 'PATCH', update).then(onSettings)
  }

  function auth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    void action(async () => {
      const name = form.get('name')
      await api(`/auth/${register ? 'register' : 'login'}`, 'POST', {
        email: form.get('email'), password: form.get('password'), ...(name ? { name } : {}),
      })
      await onIdentity()
    }, register ? 'Your account is ready.' : 'Signed in.')
  }

  function saveProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!draft) return
    void action(async () => {
      const saved: ProviderSelection = draft.id === 'chatgpt' ? { ...draft, reasoningEffort: chosenEffort, credentialSource: undefined }
        : { ...draft, credentialSource, apiKey: credentialSource === 'user' ? draft.apiKey?.trim() || undefined : undefined }
      const { apiKey: _apiKey, ...publicSelection } = saved
      await updateSettings({ provider: publicSelection })
      onSelection(saved)
    }, 'Model preference saved.')
  }

  return (
    <>
      <nav className="dialog-tabs" aria-label="Settings sections">
        {([['provider', 'AI providers'], ['study', 'Learning'], ['account', 'Account & data']] as const).map(([id, label]) => (
          <button type="button" key={id} className={tab === id ? 'selected' : ''} onClick={() => { onTab(id); setError(''); setMessage('') }}>{label}</button>
        ))}
      </nav>
      {tab === 'provider' && (
        <>
          <ChatGPTConnection userId={data.user.id} onChanged={async model => {
            const next = await onDataChange()
            if (model && next.providers.some(item => item.id === 'chatgpt' && item.enabled)) {
              setDraft({ id: 'chatgpt', model })
              setDiscovered(undefined)
            }
          }} />
          <form className="fields" onSubmit={saveProvider}>
            <p className="field-help">Choose where Study AI runs your tutor. ChatGPT study requests use one approval per connection. Other cloud providers ask before each send.</p>
            <label>Provider <span className="select"><select value={draft?.id ?? ''} onChange={(event) => {
              const next = data.providers.find(item => item.id === event.target.value)
              if (next) setDraft({ id: next.id, model: next.defaultModel,
                ...(next.acceptsUserKey && { credentialSource: next.enabled ? 'instance' : 'user' }),
              })
            }}><option value="" disabled>Choose a provider</option>{data.providers.map(item => <option key={item.id} value={item.id}>{item.name}{!item.enabled && !item.acceptsUserKey ? item.id === 'chatgpt' ? ' (sign-in required)' : ' (server setup required)' : ''}</option>)}</select><ChevronDown size={15} /></span></label>
            {provider && draft && (
              <>
                <div className="model-row"><label>Model {provider.id === 'chatgpt' ? <span className="select">
                  <select value={modelOptions.includes(draft.model) ? draft.model : ''} disabled={!provider.enabled} required
                    onChange={event => setDraft({ ...draft, model: event.target.value, reasoningEffort: undefined })}>
                    <option value="" disabled>{provider.enabled ? 'Choose a model' : 'Connect a ChatGPT plan'}</option>
                    {modelOptions.map(model => <option key={model} value={model}>{provider.modelNames?.[model] ?? model}</option>)}
                  </select><ChevronDown size={15} /></span> : <>
                    <input list="provider-model-options" value={draft.model} maxLength={240} required onChange={event => setDraft({ ...draft, model: event.target.value, reasoningEffort: undefined })} />
                    <datalist id="provider-model-options">{modelOptions.map(model => <option key={model} value={model} />)}</datalist></>
                  }</label>
                  <button className="button" type="button" disabled={busy || !canRefreshModels} onClick={() => void action(async () => {
                    const { models } = await api<{ models: string[] }>(`/providers/${provider.id}/models`, 'POST', {
                      credentialSource, ...(credentialSource === 'user' && draft.apiKey?.trim() ? { apiKey: draft.apiKey.trim() } : {}),
                    })
                    setDiscovered({ providerId: provider.id, models })
                    if (provider.id === 'chatgpt') await onDataChange()
                  }, 'Model list refreshed.')}><RefreshCw size={14} /> Refresh models</button>
                </div>
                {effortOptions?.length ? <label>Reasoning effort <span className="select">
                  <select value={chosenEffort ?? ''} onChange={event => {
                    const value = event.currentTarget.value
                    setDraft({ ...draft, reasoningEffort: effortOptions.find(effort => effort === value) })
                  }}>
                    <ReasoningEffortOptions efforts={effortOptions} defaultEffort={modelCapabilities?.defaultReasoningEffort} />
                  </select><ChevronDown size={15} /></span></label> : null}
                {provider.enabled && credentialSource && <label>Inference access <span className="select">
                  <select value={credentialSource} onChange={event => setDraft({
                    ...draft, credentialSource: event.target.value === 'instance' ? 'instance' : 'user',
                    apiKey: event.target.value === 'instance' ? undefined : draft.apiKey,
                  })}>
                    <option value="instance">Use instance access</option>
                    <option value="user">Use my API key</option>
                  </select><ChevronDown size={15} /></span></label>}
                {credentialSource === 'user' && (
                  <label><span><KeyRound size={14} /> API key</span>
                    <input type="password" autoComplete="off" value={draft.apiKey ?? ''} placeholder="Enter your provider API key" onChange={event => setDraft({ ...draft, apiKey: event.target.value })} />
                    <small>This key stays in this tab until you reload. Provider API usage may incur charges.</small>
                  </label>
                )}
                {provider.funding === 'local' && <p className="info-line"><Server size={16} /> Local inference uses the runtime configured on the server.</p>}
                {provider.id === 'chatgpt' && <p className="info-line"><Shield size={16} /> Usage draws from the connected ChatGPT plan or eligible credits.</p>}
                {!provider.enabled && !provider.acceptsUserKey && provider.id !== 'chatgpt' && <p className="info-line"><Server size={16} /> Configure this endpoint in the server environment before generating a reply.</p>}
              </>
            )}
            <div className="dialog-actions"><button className="button primary" type="submit" disabled={busy || !draft || (draft.id === 'chatgpt' && !provider?.enabled)}>Save model preference</button></div>
          </form>
        </>
      )}
      {tab === 'study' && (
        <div className="fields">
          <label>Appearance <span className="select"><select value={data.settings.appearance} disabled={busy} onChange={event => void action(() => updateSettings({ appearance: event.target.value as Settings['appearance'] }))}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select><ChevronDown size={15} /></span></label>
          <label>Default learning mode <span className="select"><select value={data.settings.defaultMode} disabled={busy} onChange={event => void action(() => updateSettings({ defaultMode: event.target.value as Settings['defaultMode'] }))}>{modeOrder.map(mode => <option value={mode} key={mode}>{modeInfo[mode].label}</option>)}</select><ChevronDown size={15} /></span></label>
          <label>Teaching style <span className="select"><select value={data.settings.teachingStyle || 'adaptive'} disabled={busy} onChange={event => void action(() => updateSettings({ teachingStyle: event.target.value }))}>
            <option value="adaptive">Adaptive</option><option value="direct">Direct explanations</option><option value="socratic">Guided questions</option><option value="visual">Visual explanations</option><option value="practical">Practical examples</option><option value="exam">Exam practice</option>
          </select><ChevronDown size={15} /></span></label>
          <div className="model-row learning-options">
            <label>Learning pace <span className="select"><select value={data.settings.pace || 'adaptive'} disabled={busy} onChange={event => void action(() => updateSettings({ pace: event.target.value }))}><option value="adaptive">Adaptive</option><option value="steady">Steady</option><option value="fast">Fast</option></select><ChevronDown size={15} /></span></label>
            <label>Difficulty <span className="select"><select value={data.settings.difficulty || 'adaptive'} disabled={busy} onChange={event => void action(() => updateSettings({ difficulty: event.target.value }))}><option value="adaptive">Adaptive</option><option value="beginner">Beginner</option><option value="intermediate">Intermediate</option><option value="advanced">Advanced</option></select><ChevronDown size={15} /></span></label>
          </div>
          <label>Explanation length <span className="select"><select value={data.settings.explanationDepth ?? 'adaptive'} disabled={busy} onChange={event => void action(() => updateSettings({ explanationDepth: event.target.value as Settings['explanationDepth'] }))}><option value="adaptive">Adaptive</option><option value="brief">Brief</option><option value="detailed">Detailed</option></select><ChevronDown size={15} /></span></label>
          <label className="check-field"><input type="checkbox" checked={!!data.settings.deckDueOnly} disabled={busy} onChange={event => void action(() => updateSettings({ deckDueOnly: event.target.checked }))} /><span>Open flashcard decks in due-only view</span></label>
          <label className="check-field"><input type="checkbox" checked={data.settings.memoryEnabled} disabled={busy} onChange={event => void action(() => updateSettings({ memoryEnabled: event.target.checked }))} /><span>Use learning memory <small>Use your recorded progress and knowledge gaps to personalize future sessions.</small></span></label>
          {data.knowledge.length > 0 && <div className="dialog-actions">{confirmMemory && <button className="button" type="button" onClick={() => setConfirmMemory(false)}>Cancel</button>}<button className="button danger" disabled={busy} type="button" onClick={() => {
            if (!confirmMemory) { setConfirmMemory(true); return }
            void action(async () => { await api('/knowledge', 'DELETE'); await onDataChange(); setConfirmMemory(false) }, 'Learning memory cleared.')
          }}>{confirmMemory ? 'Confirm clearing learning memory' : 'Clear learning memory'}</button></div>}
        </div>
      )}
      {tab === 'account' && (
        <>
          {data.user.isGuest ? (
            <form className="fields" onSubmit={auth}>
              <p className="field-help">Your guest workspace is saved in this browser. Create an account to open it on another device.</p>
              {register && <label>Name <input name="name" autoComplete="name" maxLength={60} required /></label>}
              <label>Email <input type="email" name="email" autoComplete="email" required /></label>
              <label>Password <input type="password" name="password" minLength={10} maxLength={200} autoComplete={register ? 'new-password' : 'current-password'} required /></label>
              <div className="dialog-actions"><button type="button" className="button quiet" onClick={() => { setRegister(!register); setError('') }}>{register ? 'I already have an account' : 'Create an account'}</button><button className="button primary" type="submit" disabled={busy}>{register ? 'Create account' : 'Sign in'}</button></div>
            </form>
          ) : (
            <div className="account-line">
              <span className="avatar">{data.user.name.slice(0, 1).toUpperCase()}</span><div><strong>{data.user.name}</strong><p>{data.user.email}</p></div>
              <button type="button" className="button" disabled={busy} onClick={() => void action(async () => { await api('/auth/logout', 'POST'); await onIdentity() })}><LogOut size={15} /> Sign out</button>
            </div>
          )}
          <div className="privacy-actions">
            <p className="info-line"><Shield size={17} /> Export or delete the data saved to this workspace.</p>
            <div className="dialog-actions">
              <a className="button" href="/api/export" download="study-ai-data.json"><Download size={16} /> Export data</a>
              <button type="button" className="button danger" disabled={busy} onClick={() => setConfirmDelete(!confirmDelete)}><Trash2 size={15} /> Delete workspace</button>
            </div>
            {confirmDelete && <div className="delete-confirm"><p>Permanently delete this account or guest workspace and all of its study data?</p><div className="dialog-actions"><button className="button" type="button" onClick={() => setConfirmDelete(false)}>Cancel</button><button className="button danger" type="button" disabled={busy} onClick={() => void action(async () => { await api('/account', 'DELETE'); setConfirmDelete(false); await onIdentity() }, 'Workspace deleted.')}>Delete permanently</button></div></div>}
          </div>
        </>
      )}
      {error && <p className="notice error" role="alert">{error}</p>}
      {message && <p className="notice" role="status">{message}</p>}
    </>
  )
}
