// What says a person is at the tab. `wheel`, not `scroll`: the page scrolls itself too.
// A finger's scroll starts with a pointerdown.
//
// Two readers, and they share the events but NOT a clock. The sync poll counts coming
// back to the tab as being at it, so that it asks at once (sync-provider.tsx); the
// auto-relock must not, since coming back late is the case it is for (lock-provider.tsx).
//
// Not seen: a press inside a cross-origin iframe (Paddle's checkout, the only one), which
// never reaches this window.
const INPUT_EVENTS = ['pointerdown', 'keydown', 'wheel'] as const;

// Captured, so a handler that stops the event doesn't hide the person. Every click, key
// and wheel tick lands on `listener`, so it should do no more than read a clock.
const OPTIONS = { capture: true, passive: true };

export function onTabInput(listener: () => void): () => void {
  for (const type of INPUT_EVENTS) window.addEventListener(type, listener, OPTIONS);
  return () => {
    for (const type of INPUT_EVENTS) window.removeEventListener(type, listener, OPTIONS);
  };
}
