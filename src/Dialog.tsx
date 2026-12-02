import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react'
import { X } from 'lucide-react'

export function Dialog({ title, children, onClose, wide = false, closeDisabled = false, returnFocusRef, fallbackFocusRef }: {
  title: string
  children: ReactNode
  onClose: () => void
  wide?: boolean
  closeDisabled?: boolean
  returnFocusRef?: RefObject<HTMLElement | null>
  fallbackFocusRef?: RefObject<HTMLElement | null>
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current
    const active = document.activeElement
    const opener = returnFocusRef?.current ?? (active instanceof HTMLElement && active !== document.body ? active : null)
    dialog?.showModal()
    return () => {
      dialog?.close()
      for (const target of [opener, fallbackFocusRef?.current]) {
        if (target?.isConnected && target.getClientRects().length && getComputedStyle(target).visibility === 'visible'
          && !target.closest('[inert]') && !target.matches(':disabled')) {
          target.focus({ preventScroll: true })
          break
        }
      }
    }
  }, [returnFocusRef, fallbackFocusRef])
  return (
    <dialog
      ref={ref}
      className={wide ? 'dialog dialog-wide' : 'dialog'}
      aria-labelledby={titleId}
      onCancel={event => {
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        if (!closeDisabled) onClose()
      }}
      onClick={event => { if (!closeDisabled && event.target === event.currentTarget) onClose() }}
    >
      <div className="dialog-inner">
        <div className="dialog-heading">
          <h2 id={titleId}>{title}</h2>
          <button className="icon-button" type="button" title="Close dialog" aria-label="Close dialog" disabled={closeDisabled} onClick={onClose}><X size={19} /></button>
        </div>
        {children}
      </div>
    </dialog>
  )
}
