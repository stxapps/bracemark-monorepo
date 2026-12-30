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
//
// `passive` for all but a key: the auto-relock cancels the key that finds the time up
// (lock-provider.tsx), and a passive listener can't. A key never holds up scrolling the way
// a wheel listener does.
const optionsFor = (type: (typeof INPUT_EVENTS)[number]) => ({
  capture: true,
  passive: type !== 'keydown',
});

export function onTabInput(listener: (event: Event) => void): () => void {
  for (const type of INPUT_EVENTS) window.addEventListener(type, listener, optionsFor(type));
  return () => {
    for (const type of INPUT_EVENTS) window.removeEventListener(type, listener, optionsFor(type));
  };
}
