// The sheet where the SYSTEM draws the card — iOS 27, an extension built with
// the iOS 27 SDK (`systemCard`, share-keyboard.ts; docs/share-sheet.md, _the
// sheet on iOS 27_). The panel fills the card instead of floating at its foot:
// Save moves into the header's top bar, and the pickers' lists take the card's
// height. Everywhere else the sheet keeps its floating panel, which
// share-screen.spec.tsx covers with the module absent (as it is under jest).
import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { TestInstance } from 'test-renderer';

import { loadShareTaxonomy, saveSharedDraft } from '@stxapps/expo-react/data/share-store';
import { MY_LIST_ID } from '@stxapps/shared';

import { closeShareSheet } from './share-host';
import { ShareScreen } from './share-screen';

jest.mock('./share-keyboard', () => ({
  ...jest.requireActual<typeof import('./share-keyboard')>('./share-keyboard'),
  systemCard: true,
}));
jest.mock('@stxapps/expo-react/data/share-store', () => ({
  loadShareTaxonomy: jest.fn(),
  saveSharedDraft: jest.fn(),
}));
jest.mock('@stxapps/expo-crypto/lib/ids', () => ({ newId: jest.fn(() => 'minted') }));
jest.mock('./share-host', () => ({ closeShareSheet: jest.fn() }));
jest.mock('./share-swipe-guard', () => ({ ShareSwipeGuard: () => null }));
jest.mock('../../lib/api-client', () => ({ apiClient: { call: jest.fn() } }));
// The scroller's bounds are its className, so the stand-in records it and
// renders nothing: the rows themselves are share-screen.spec.tsx's.
const mockScrollerClasses: string[] = [];
jest.mock('../../components/links/picker-scroller', () => ({
  PickerScroller: ({ className }: { className?: string }) => {
    mockScrollerClasses.push(className ?? '');
    return null;
  },
}));

const TAXONOMY = {
  owner: 'alice',
  lists: [{ id: MY_LIST_ID, name: 'My List', depth: 0, rank: 'a0' }],
  tags: [{ id: 'tag-a', name: 'alpha', rank: 'a0' }],
  linkCount: 3,
  maxLinks: null,
};

beforeEach(() => {
  (closeShareSheet as jest.Mock).mockReset();
  mockScrollerClasses.length = 0;
  (loadShareTaxonomy as jest.Mock).mockReset().mockResolvedValue(TAXONOMY);
  (saveSharedDraft as jest.Mock).mockReset().mockResolvedValue('saved');
});

// Every testID in the tree, in render order.
function testIDs(): string[] {
  const ids: string[] = [];
  const walk = (node: TestInstance) => {
    const id = node.props.testID;
    if (typeof id === 'string' && ids[ids.length - 1] !== id) ids.push(id);
    node.children.forEach((child) => {
      if (typeof child !== 'string') walk(child);
    });
  };
  if (screen.root) walk(screen.root);
  return ids;
}

test('Save is in the top bar, once, ahead of the page and the rows', async () => {
  await render(<ShareScreen url="https://example.com/a" title="A page" />);
  await screen.findByTestId('share-list-row');

  expect(screen.getAllByTestId('share-add')).toHaveLength(1);
  const order = testIDs();
  // Close on the left, Save on the right, both before the body.
  expect(order.indexOf('share-close')).toBeLessThan(order.indexOf('share-add'));
  expect(order.indexOf('share-add')).toBeLessThan(order.indexOf('share-list-row'));
});

test('the top-bar Save still saves', async () => {
  await render(<ShareScreen url="https://example.com/a" />);
  await fireEvent.press(await screen.findByTestId('share-add'));
  await waitFor(() => expect(saveSharedDraft).toHaveBeenCalledTimes(1));
  expect(await screen.findByTestId('share-saved')).toBeTruthy();
});

test("the pickers' lists fill the card", async () => {
  await render(<ShareScreen url="https://example.com/a" />);
  await fireEvent.press(await screen.findByTestId('share-list-row'));
  await screen.findByTestId('share-list-input');
  await fireEvent.press(screen.getByTestId('share-back'));
  await fireEvent.press(await screen.findByTestId('share-tags-row'));

  expect(mockScrollerClasses.length).toBeGreaterThan(0);
  for (const className of mockScrollerClasses) {
    expect(className).toContain('flex-1');
    expect(className).not.toContain('max-h-72');
  }
});

// A full-height card has no bottom to anchor a button to, and a Done in the top
// bar beside back would be a second button for one action: a pick applies as
// it is made. So the pickers have NO Done on the card — the top bar's back is
// the way out, icon-only on the left, with the picker's title in the middle.
test.each([
  ['share-list-row', 'share-list-input', 'Choose list'],
  ['share-tags-row', 'share-tag-input', 'Add tags'],
])('the picker behind %s has no Done, and back returns', async (row, input, title) => {
  await render(<ShareScreen url="https://example.com/a" />);
  await fireEvent.press(await screen.findByTestId(row));
  await screen.findByTestId(input);

  expect(screen.queryByText('Done')).toBeNull();
  expect(screen.getByRole('heading', { name: title })).toBeTruthy();
  expect(screen.getByLabelText('Back')).toBeTruthy();

  await fireEvent.press(screen.getByTestId('share-back'));
  expect(await screen.findByTestId(row)).toBeTruthy();
});

// A terminal screen's way out is the top bar's, like every other screen's on the
// card: one Close, and no button under the message.
test.each([
  ['share-signed-out', { ...TAXONOMY, owner: null }, 'https://example.com/a'],
  ['share-no-url', TAXONOMY, null],
  ['share-quota', { ...TAXONOMY, linkCount: 200, maxLinks: 200 }, 'https://example.com/a'],
])('%s closes from the top bar, and only there', async (testID, taxonomy, url) => {
  (loadShareTaxonomy as jest.Mock).mockResolvedValue(taxonomy);
  await render(<ShareScreen url={url} />);
  await screen.findByTestId(testID);

  expect(screen.queryByText('Close')).toBeNull();
  expect(screen.getAllByLabelText('Close')).toHaveLength(1);

  await fireEvent.press(screen.getByTestId('share-close'));
  expect(closeShareSheet).toHaveBeenCalledTimes(1);
});
