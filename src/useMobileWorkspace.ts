import { useEffect, useRef } from 'react';

export function useMobileWorkspace(
  mobile: boolean,
  open: boolean,
  blocked: boolean,
  setOpen: (open: boolean) => void,
  setExpanded: (expanded: boolean) => void,
) {
  const paneRef = useRef<HTMLElement>(null);
  const workspaceTriggerRef = useRef<HTMLButtonElement>(null);
  const overlayOpen = mobile && open;
  const wasOverlayOpen = useRef(false);

  useEffect(() => {
    if (overlayOpen && !blocked) paneRef.current?.focus({ preventScroll: true });
    if (!overlayOpen && wasOverlayOpen.current && mobile && !blocked) {
      workspaceTriggerRef.current?.focus({ preventScroll: true });
    }
    wasOverlayOpen.current = overlayOpen;
  }, [blocked, mobile, overlayOpen]);

  useEffect(() => {
    if (!overlayOpen || blocked) return;
    function handleKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      setExpanded(false);
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [blocked, overlayOpen, setExpanded, setOpen]);

  return { overlayOpen, paneRef, workspaceTriggerRef };
}
