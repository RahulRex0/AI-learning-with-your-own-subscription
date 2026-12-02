import { useEffect, useRef, useState } from 'react';

const mobileQuery = '(max-width: 840px)';

export function useMobileNavigation(open: boolean, setOpen: (open: boolean) => void) {
  const [mobile, setMobile] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const drawerOpen = mobile && open;

  useEffect(() => {
    const query = window.matchMedia(mobileQuery);
    function update() {
      setMobile(query.matches);
      if (!query.matches) setOpen(false);
    }
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, [setOpen]);

  useEffect(() => {
    if (!drawerOpen) return;
    const focusFrame = window.requestAnimationFrame(() => closeRef.current?.focus({ preventScroll: true }));
    function handleKey(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        return;
      }
      if (event.key !== 'Tab' || !sidebarRef.current) return;
      const controls = Array.from(sidebarRef.current.querySelectorAll<HTMLElement>(
        ':is(button, [href], input, select, textarea, [tabindex]):not([disabled]):not([tabindex="-1"])',
      )).filter(control => control.getClientRects().length > 0);
      const first = controls[0];
      const last = controls.at(-1);
      if (!first || !last) return;
      const focused = document.activeElement;
      const boundary = event.shiftKey ? first : last;
      if (focused === boundary || !sidebarRef.current.contains(focused)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      window.removeEventListener('keydown', handleKey);
      if (window.matchMedia(mobileQuery).matches) openerRef.current?.focus({ preventScroll: true });
    };
  }, [drawerOpen, setOpen]);

  return { mobile, drawerOpen, sidebarRef, openerRef, closeRef };
}
