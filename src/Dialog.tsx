import { useEffect, useId, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'

export function Dialog({ title, children, onClose, wide = false, closeDisabled = false }: {
  title: string
  children: ReactNode
  onClose: () => void
  wide?: boolean
  closeDisabled?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    ref.current?.showModal()
  }, [])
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
