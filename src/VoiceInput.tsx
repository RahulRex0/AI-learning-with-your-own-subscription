import { Download, Mic, Square } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

type Availability = 'available' | 'downloadable' | 'downloading' | 'unavailable'
type SpeechOptions = { langs: string[]; processLocally: true }

interface Recognition {
  lang: string
  processLocally: boolean
  continuous: boolean
  onstart: (() => void) | null
  onend: (() => void) | null
  onresult: ((event: { resultIndex: number; results: SpeechRecognitionResultList }) => void) | null
  onerror: ((event: { error: string }) => void) | null
  start(): void
  stop(): void
  abort(): void
}

interface RecognitionConstructor {
  new(): Recognition
  prototype: Recognition
  available(options: SpeechOptions): Promise<Availability>
  install(options: SpeechOptions): Promise<boolean>
}

type VoiceState =
  | { phase: 'idle' | 'checking' | 'installing' | 'listening' | 'finishing'; message?: string }
  | { phase: 'prepare'; language: string; message: string }

function localRecognition() {
  if (!window.isSecureContext) return undefined
  const browser = window as Window & { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor }
  return [browser.SpeechRecognition, browser.webkitSpeechRecognition].find(candidate => typeof candidate === 'function' &&
    'processLocally' in candidate.prototype && typeof candidate.available === 'function' && typeof candidate.install === 'function')
}

const idle: VoiceState = { phase: 'idle' }
const speechErrors: Record<string, string> = {
  'not-allowed': 'Allow microphone access in your browser to dictate.',
  'audio-capture': 'The browser could not use your microphone.',
  'no-speech': 'No speech was detected. Try dictating again.',
  'service-not-allowed': 'On-device dictation is unavailable. Check your browser settings or try again.',
  'language-not-supported': 'On-device dictation is unavailable for this language.',
  aborted: 'Dictation was canceled.',
}

export function VoiceInput({ disabled, onTranscript }: { disabled: boolean; onTranscript: (text: string) => void }) {
  const [engine, setEngine] = useState<{ create: RecognitionConstructor }>()
  const [state, setState] = useState<VoiceState>(idle)
  const active = useRef<{ recognition?: Recognition } | null>(null)
  const transcript = useRef(onTranscript)

  useEffect(() => {
    const create = localRecognition()
    if (create) setEngine({ create })
  }, [])

  useLayoutEffect(() => { transcript.current = onTranscript }, [onTranscript])

  useLayoutEffect(() => {
    function cancel() {
      const attempt = active.current
      active.current = null
      attempt?.recognition?.abort()
    }
    function leavePage() {
      cancel()
      setState(idle)
    }
    if (disabled) setState(idle)
    window.addEventListener('pagehide', leavePage)
    return () => {
      window.removeEventListener('pagehide', leavePage)
      cancel()
    }
  }, [disabled])

  async function dictate() {
    if (!engine || disabled) return
    if (state.phase === 'listening') {
      setState({ phase: 'finishing', message: 'Finishing dictation…' })
      active.current?.recognition?.stop()
      return
    }
    if (active.current) return

    const attempt: { recognition?: Recognition } = {}
    active.current = attempt
    const finish = (next: VoiceState) => {
      if (active.current !== attempt) return false
      active.current = null
      setState(next)
      return true
    }
    const report = (message: string) => finish({ phase: 'idle', message })
    const options = (language: string): SpeechOptions => ({ langs: [language], processLocally: true })

    try {
      if (state.phase === 'prepare') {
        setState({ phase: 'installing', message: 'Preparing on-device speech recognition…' })
        const ready = await engine.create.install(options(state.language))
        report(ready ? 'Local dictation is ready. Select the microphone to begin.' : 'The speech pack could not be installed. Try again.')
        return
      }

      setState({ phase: 'checking', message: 'Checking for local dictation…' })
      let language = navigator.language || 'en-US'
      let availability = await engine.create.available(options(language))
      if (active.current !== attempt) return
      if (availability === 'unavailable' && /^en(?:-|$)/i.test(language) && language !== 'en-US') {
        language = 'en-US'
        availability = await engine.create.available(options(language))
      }
      if (active.current !== attempt) return
      if (availability === 'downloadable') {
        finish({ phase: 'prepare', language, message: 'Prepare local dictation. Your browser may download a speech pack.' })
        return
      }
      if (availability !== 'available') {
        report(availability === 'downloading' ? 'Your browser is downloading the speech pack. Try again shortly.' : speechErrors['language-not-supported'])
        return
      }

      const recognition = new engine.create()
      recognition.processLocally = true
      if (recognition.processLocally !== true) throw new Error('Local recognition could not be enabled.')
      recognition.lang = language
      recognition.continuous = true

      const parts: string[] = []
      recognition.onstart = () => {
        if (active.current === attempt) setState(current => current.phase === 'listening' ? { phase: 'listening', message: 'Listening on this device…' } : current)
      }
      recognition.onresult = ({ resultIndex, results }) => {
        if (active.current !== attempt) return
        for (let index = resultIndex; index < results.length; index++) {
          const result = results[index]
          if (result.isFinal && result.length) parts[index] = result[0].transcript.trim()
        }
      }
      recognition.onerror = event => { report(speechErrors[event.error] ?? 'On-device dictation stopped. Try again.') }
      recognition.onend = () => {
        const text = parts.filter(Boolean).join(' ')
        const completed = report(text ? 'Dictation added to your draft.' : speechErrors['no-speech'])
        if (completed && text) transcript.current(text)
      }

      attempt.recognition = recognition
      setState({ phase: 'listening', message: 'Allow microphone access if prompted.' })
      recognition.start()
    } catch (error) {
      report(error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'Your browser blocked local dictation. Check its permissions and try again.'
        : 'Local dictation could not start. Try again.')
    }
  }

  if (!engine) return null
  const listening = state.phase === 'listening' || state.phase === 'finishing'
  const prepare = state.phase === 'prepare'
  const label = listening ? 'Stop dictation' : prepare ? 'Prepare local dictation' : 'Dictate message'
  const Icon = listening ? Square : prepare ? Download : Mic
  return <>
    <button className={`tool-button${listening ? ' active' : ''}`} type="button" title={label} aria-label={label}
      disabled={disabled || ['checking', 'installing', 'finishing'].includes(state.phase)} onClick={() => void dictate()}>
      <Icon size={17} aria-hidden="true" />
    </button>
    <span className="microcopy" role="status">{state.message}</span>
  </>
}
