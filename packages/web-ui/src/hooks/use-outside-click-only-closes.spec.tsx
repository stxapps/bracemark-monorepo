import { useState } from 'react';
import { createPortal } from 'react-dom';
import { act, render, screen } from '@testing-library/react';

import { Popover, PopoverAnchor, PopoverContent } from '../components/ui/popover';
import { useOutsideClickOnlyCloses } from './use-outside-click-only-closes';

// The hook is half of a contract with Radix, so these run it against the REAL
// non-modal Popover rather than a stub: what it must get right is the ORDER of
// its listeners against Radix's own (Radix defers an outside pointerdown to the
// click, docs/accessibility.md, _a click outside a popover only closes it_). A
// stubbed popover would pass with the order wrong.
//
// jsdom ships no PointerEvent, and React only needs the type and `button`, so a
// press is dispatched as MouseEvents carrying the pointer events' names — the
// sequence a browser fires for a mouse click.

const onUnder = jest.fn();
const onInside = jest.fn();
const onPortaled = jest.fn();

function Harness({ hooked = true }: { hooked?: boolean }) {
  const [open, setOpen] = useState(true);
  // Unhooked is plain Radix: the hook is called closed, so it never arms.
  const outside = useOutsideClickOnlyCloses(hooked && open, () => setOpen(false));
  return (
    <>
      <button type="button" onClick={onUnder}>
        Under the popover
      </button>
      <span data-testid="state">{open ? 'open' : 'closed'}</span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div>anchor</div>
        </PopoverAnchor>
        <PopoverContent aria-label="Panel" {...(hooked ? outside : {})}>
          <button type="button" onClick={onInside}>
            Inside
          </button>
          {/* A child portaled out of the content's DOM — an open Select's list is
              one — is still inside by the React tree, which is what Radix and the
              hook both go by. */}
          {createPortal(
            <button type="button" onClick={onPortaled}>
              Portaled
            </button>,
            document.body,
          )}
        </PopoverContent>
      </Popover>
    </>
  );
}

const state = () => screen.getByTestId('state').textContent;

const fire = (target: Element, type: string, button = 0) =>
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button }));

// Radix arms its outside-pointerdown listener on a setTimeout(0) after the
// layer mounts, and runs its deferred dismissal on one after the click.
const flushTimers = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

async function press(target: Element, button = 0) {
  act(() => {
    fire(target, 'pointerdown', button);
  });
  act(() => {
    fire(target, 'mousedown', button);
    fire(target, 'pointerup', button);
    fire(target, 'mouseup', button);
    fire(target, 'click', button);
  });
  await flushTimers();
}

async function mount(hooked = true) {
  render(<Harness hooked={hooked} />);
  await flushTimers();
  expect(state()).toBe('open');
}

beforeEach(() => {
  jest.clearAllMocks();
  document.body.style.pointerEvents = '';
});

describe('useOutsideClickOnlyCloses', () => {
  it('lets plain Radix close AND land the outside click — the bug the hook exists for', async () => {
    // The positive control for every "never lands" below: this press sequence is
    // real enough to reach the button under the popover.
    await mount(false);
    await press(screen.getByRole('button', { name: 'Under the popover' }));
    expect(onUnder).toHaveBeenCalledTimes(1);
    expect(state()).toBe('closed');
  });

  it('closes on a click outside, and the click never reaches what is under it', async () => {
    await mount();
    await press(screen.getByRole('button', { name: 'Under the popover' }));
    expect(onUnder).not.toHaveBeenCalled();
    expect(state()).toBe('closed');
  });

  it('lets a click inside through, a portaled child included, and stays open', async () => {
    await mount();
    await press(screen.getByRole('button', { name: 'Inside' }));
    await press(screen.getByRole('button', { name: 'Portaled' }));
    expect(onInside).toHaveBeenCalledTimes(1);
    expect(onPortaled).toHaveBeenCalledTimes(1);
    expect(state()).toBe('open');
  });

  it('stays open through a press that never becomes a click, then stands down', async () => {
    // A touch-scroll of the list behind: pointerdown, no click. The panel must
    // stay up (the list scrolls beside it), and the armed swallow must not
    // outlive its backstop and eat an unrelated click later — here a keyboard
    // activation, which fires a click with no pointerdown of its own.
    await mount();
    const under = screen.getByRole('button', { name: 'Under the popover' });
    act(() => {
      fire(under, 'pointerdown');
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 1050)));
    expect(state()).toBe('open');
    act(() => {
      fire(under, 'click');
    });
    expect(onUnder).toHaveBeenCalledTimes(1);
  });

  it('stands down while a modal layer above owns outside clicks (an open Select, the paywall)', async () => {
    // Radix marks such a layer by `pointer-events: none` on <body>; its own
    // outside click is its to handle, and swallowing it would eat that too.
    await mount();
    document.body.style.pointerEvents = 'none';
    await press(screen.getByRole('button', { name: 'Under the popover' }));
    expect(onUnder).toHaveBeenCalledTimes(1);
  });
});
