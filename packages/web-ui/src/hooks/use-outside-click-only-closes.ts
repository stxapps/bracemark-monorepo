import { useEffect, useRef } from 'react';

// For a NON-modal popover that must still treat a click outside as "close" and
// nothing else — and leave the page behind it scrollable, which `modal` would lock.
// View options is the one that wants both: it is read beside the list it changes.
//
// Why not just Radix: its Popover defers an outside pointerdown to the CLICK
// (`deferPointerDownOutside`) and dismisses after that click has landed, so the
// click meant to put the panel away also opens the link under it. And any listener
// armed from `onPointerDownOutside` is armed too late for that same click. So this
// decides at pointerdown, on its own:
//
//   - INSIDE is Radix's own test: a React `onPointerDownCapture` on the content
//     (spread the returned prop onto PopoverContent). React events follow the React
//     tree through portals, so the popover's own Select menus count as inside.
//   - The window's BUBBLE-phase pointerdown runs after React's root handlers, so by
//     then that flag is set. Outside, it arms one capture-phase `click` listener on
//     the window — ahead of everything — which swallows the click (no navigation,
//     no handler) and closes the popover itself. Radix never sees that click, so
//     it doesn't close it a second time.
//   - Disarmed by the click, by the next pointerdown (a press that never became a
//     click: a touch-scroll, a drag off its target), or a 1s backstop.
//   - Not armed while another modal layer is open above (an open Select, the
//     paywall): Radix marks that by `pointer-events: none` on <body>, and that
//     layer's own outside click is its to handle.
//
// A wheel, a trackpad or a touch-scroll fires no click, so the page behind
// scrolls freely with the popover open.
const BACKSTOP_MS = 1000;

export function useOutsideClickOnlyCloses(open: boolean, close: () => void) {
  const inside = useRef(false);
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  });

  useEffect(() => {
    if (!open) return;
    let disarm: (() => void) | null = null;

    const onPointerDown = (event: PointerEvent) => {
      const wasInside = inside.current;
      inside.current = false;
      disarm?.();
      if (wasInside || event.button !== 0) return;
      if (document.body.style.pointerEvents === 'none') return;

      const cleanup = () => {
        window.removeEventListener('click', swallow, true);
        clearTimeout(timer);
        disarm = null;
      };
      const swallow = (click: MouseEvent) => {
        click.preventDefault();
        click.stopPropagation();
        cleanup();
        closeRef.current();
      };
      const timer = setTimeout(cleanup, BACKSTOP_MS);
      window.addEventListener('click', swallow, true);
      disarm = cleanup;
    };

    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      disarm?.();
    };
  }, [open]);

  return {
    onPointerDownCapture: () => {
      inside.current = true;
    },
  };
}
