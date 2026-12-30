// The in-app sheet's contract with its bodies (components/ui/sheet.tsx). The add
// panel, the link editor and Advanced Search all lean on the same three
// promises, and each is silent when broken:
//
//   - the ✕ is DELIBERATE and Android's back is ACCIDENTAL — a dirty editor
//     guards the second by swallowing it, so the two must reach different
//     callbacks, or the ✕ goes dead exactly when it is wanted (docs/editors.md,
//     invariant 3);
//   - while a sheet is open the subtree it covers leaves the accessibility tree,
//     which is SheetCovered's job and nothing else's;
//   - a sheet outside a SheetHost has no box to cover and no count to raise —
//     it would draw over whatever its parent happens to be and hide nothing —
//     so it must throw instead;
//   - Android's back reaches the sheet only while it is the thing on screen and
//     only after anything opened over it — a picker, registered later, answers
//     first however often the body re-renders, and a covering route or a relock
//     gets the press instead;
//   - a touch on the body's plain text is claimed INSIDE the scroller, not by
//     the panel Pressable around it, or on iOS a drag that starts on a label
//     does not scroll (components/ui/scroll-claim.tsx).
//
// The geometry (the avoider, the reveal, the swipe) and the drag itself are
// device behaviour (docs/soft-keyboard.md, _the in-app sheet_); none of it is
// asserted here.

import * as React from 'react';
import { BackHandler, Text, View } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';

import { AppCover, useAppCovered } from '../../contexts/app-cover';
import type { FocusedFieldReveal } from '../../lib/use-focused-field-reveal';
import { touchClaim } from '../../testing/scroll-claim';
import { Sheet, SheetCovered, SheetHost, useSheetOpen } from './sheet';

// Whether the links route is the one on screen — false once another route
// (Subscription, Settings) is pushed over it with the sheet still mounted.
let mockFocused = true;
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useIsFocused: () => mockFocused,
}));

// The reveal's worklets need a mounted native scroller; the shell only passes
// its handles through.
const reveal = {
  scrollRef: React.createRef(),
  onScroll: jest.fn(),
  content: React.createRef(),
  onFieldFocus: jest.fn(),
  onFieldBlur: jest.fn(),
  onContentLayout: jest.fn(),
} as unknown as FocusedFieldReveal;

// React Native 0.88 hands a back handler its event; this one is all a sheet sees.
type BackListener = Parameters<typeof BackHandler.addEventListener>[1];
const BACK_PRESS: Parameters<BackListener>[0] = { type: 'hardwareBackPress', timeStamp: 0 };
let backListeners: BackListener[] = [];

beforeEach(() => {
  mockFocused = true;
  backListeners = [];
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_event, listener) => {
    backListeners.push(listener);
    return { remove: () => (backListeners = backListeners.filter((l) => l !== listener)) };
  });
});

afterEach(() => jest.restoreAllMocks());

async function renderSheet(open: boolean, onClose = jest.fn(), onDismiss = jest.fn()) {
  const tree = (isOpen: boolean) => (
    <SheetHost>
      <SheetCovered>
        <View testID="covered" />
      </SheetCovered>
      {isOpen && (
        <Sheet
          title="Edit link"
          closeLabel="Close edit link"
          onClose={onClose}
          onDismiss={onDismiss}
          reveal={reveal}
        >
          <Text>body</Text>
        </Sheet>
      )}
    </SheetHost>
  );
  const utils = await render(tree(open));
  return {
    ...utils,
    rerenderOpen: (isOpen: boolean) => utils.rerender(tree(isOpen)),
    onClose,
    onDismiss,
  };
}

it('sends the ✕ to onClose and Android back to onDismiss, and consumes the back press', async () => {
  const { onClose, onDismiss } = await renderSheet(true);

  await fireEvent.press(screen.getByLabelText('Close edit link'));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onDismiss).not.toHaveBeenCalled();

  // Consumed whatever the caller does with it, so it never falls through to
  // the navigator and pops the links screen out from under the sheet.
  expect(backListeners.at(-1)?.(BACK_PRESS)).toBe(true);
  expect(onDismiss).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('keeps a picker opened over it answering back first, across body re-renders', async () => {
  const tree = (onDismiss: () => void) => (
    <SheetHost>
      <Sheet
        title="Edit link"
        closeLabel="Close edit link"
        onClose={jest.fn()}
        onDismiss={onDismiss}
        reveal={reveal}
      >
        <Text>body</Text>
      </Sheet>
    </SheetHost>
  );
  const first = jest.fn();
  const { rerender } = await render(tree(first));
  // A kit Dialog opened from the body registers after the sheet (BackHandler
  // runs listeners newest-first) and closes itself on back.
  const picker = jest.fn(() => true);
  BackHandler.addEventListener('hardwareBackPress', picker);

  // A tag toggled in the picker re-renders the body, and the callers' onDismiss
  // is a fresh closure every render.
  const latest = jest.fn();
  await rerender(tree(latest));

  expect(backListeners).toHaveLength(2);
  expect(backListeners.at(-1)).toBe(picker);
  // Once the picker has closed, back reaches the sheet — and its CURRENT
  // onDismiss, the one that knows the draft as it is now.
  expect(backListeners[0](BACK_PRESS)).toBe(true);
  expect(latest).toHaveBeenCalledTimes(1);
  expect(first).not.toHaveBeenCalled();
});

it('lets back fall through while another route covers it or a relock hides it', async () => {
  const onDismiss = jest.fn();
  const tree = (covered: boolean) => (
    <AppCover covered={covered}>
      <SheetHost>
        <Sheet
          title="Advanced search"
          closeLabel="Close advanced search"
          onClose={jest.fn()}
          onDismiss={onDismiss}
          reveal={reveal}
        >
          <Text>body</Text>
        </Sheet>
      </SheetHost>
    </AppCover>
  );
  const { rerender } = await render(tree(false));

  // Upgrade pushed Subscription over the links section; the sheet stays mounted.
  mockFocused = false;
  await rerender(tree(false));
  expect(backListeners[0](BACK_PRESS)).toBe(false);

  mockFocused = true;
  await rerender(tree(true));
  expect(backListeners[0](BACK_PRESS)).toBe(false);
  expect(onDismiss).not.toHaveBeenCalled();

  await rerender(tree(false));
  expect(backListeners[0](BACK_PRESS)).toBe(true);
  expect(onDismiss).toHaveBeenCalledTimes(1);
  // One registration throughout — the gates never re-order it.
  expect(BackHandler.addEventListener).toHaveBeenCalledTimes(1);
});

// The link editor while its link's list is locked (docs/locks.md, _what a lock takes with
// it_): kept for its draft, and otherwise as good as closed. Nothing reports a miss — the
// list under it would sit there dead to a screen reader and to the back key.
it('a hidden sheet stays mounted, and gives the content under it back', async () => {
  function Under() {
    return <Text testID="under">{useSheetOpen() ? 'covered' : 'live'}</Text>;
  }
  function Body() {
    return <Text>{useAppCovered() ? 'pickers down' : 'pickers up'}</Text>;
  }
  const onDismiss = jest.fn();
  const tree = (hidden: boolean) => (
    <SheetHost>
      <SheetCovered>
        <Under />
      </SheetCovered>
      <Sheet
        title="Edit link"
        closeLabel="Close edit link"
        onClose={jest.fn()}
        onDismiss={onDismiss}
        reveal={reveal}
        hidden={hidden}
      >
        <Body />
      </Sheet>
    </SheetHost>
  );
  const under = () => screen.getByTestId('under', { includeHiddenElements: true });
  const { rerender } = await render(tree(false));
  expect(under().props.children).toBe('covered');
  expect(screen.getByText('pickers up')).toBeTruthy();

  await rerender(tree(true));
  expect(screen.queryByText('Edit link')).toBeNull();
  expect(screen.getByText('pickers down', { includeHiddenElements: true })).toBeTruthy();
  expect(under().props.children).toBe('live');
  expect(backListeners[0](BACK_PRESS)).toBe(false);

  await rerender(tree(false));
  expect(screen.getByText('Edit link')).toBeTruthy();
  expect(under().props.children).toBe('covered');
  expect(backListeners[0](BACK_PRESS)).toBe(true);
  expect(onDismiss).toHaveBeenCalledTimes(1);
});

// The other half of the ordering: the topbar's search handler re-registers on
// regaining focus, which put it ahead of an open sheet's, so the covered
// content reads this and stands down instead.
it('tells the covered content whether a sheet is open', async () => {
  function Probe() {
    return <Text testID="probe">{String(useSheetOpen())}</Text>;
  }
  const tree = (isOpen: boolean) => (
    <SheetHost>
      <SheetCovered>
        <Probe />
      </SheetCovered>
      {isOpen && (
        <Sheet
          title="Advanced search"
          closeLabel="Close advanced search"
          onClose={jest.fn()}
          onDismiss={jest.fn()}
          reveal={reveal}
        >
          <Text>body</Text>
        </Sheet>
      )}
    </SheetHost>
  );
  const { rerender } = await render(tree(false));
  const probe = () => screen.getByTestId('probe', { includeHiddenElements: true });
  expect(probe()).toHaveTextContent('false');

  await rerender(tree(true));
  expect(probe()).toHaveTextContent('true');

  await rerender(tree(false));
  expect(probe()).toHaveTextContent('false');
});

it('renders its body', async () => {
  await renderSheet(true);

  expect(screen.getByText('body')).toBeTruthy();
});

it('claims a touch on body text inside the scroller, not around it', async () => {
  await renderSheet(true);
  expect(touchClaim(screen.getByText('body'))).toBe('inside');
});

it('hides the covered subtree from a screen reader while open, and only then', async () => {
  const { rerenderOpen } = await renderSheet(false);
  // The nearest ancestor of the covered content that says anything about it.
  const hidden = () => {
    let node = screen.getByTestId('covered', { includeHiddenElements: true }).parent;
    while (node && node.props.importantForAccessibility === undefined) node = node.parent;
    return node?.props.importantForAccessibility;
  };

  expect(hidden()).toBe('auto');

  await rerenderOpen(true);
  expect(hidden()).toBe('no-hide-descendants');

  await rerenderOpen(false);
  expect(hidden()).toBe('auto');
  expect(backListeners).toHaveLength(0);
});

it('throws outside a SheetHost rather than covering nothing', async () => {
  jest.spyOn(console, 'error').mockImplementation(jest.fn());

  await expect(
    render(
      <Sheet
        title="Orphan"
        closeLabel="Close"
        onClose={jest.fn()}
        onDismiss={jest.fn()}
        reveal={reveal}
      >
        <Text>body</Text>
      </Sheet>,
    ),
  ).rejects.toThrow('Sheet must be rendered inside a SheetHost');
});
