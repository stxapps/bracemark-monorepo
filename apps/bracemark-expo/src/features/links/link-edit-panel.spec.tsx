import * as React from 'react';
import { Text } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

import type { LinkItem } from '@stxapps/expo-react';

import { LinkEditPanel } from './link-edit-panel';

// One rule: an open editor is not shown past its list's lock. The sheet is drawn over
// the list, so the rows leaving (use-links) changes nothing about it, and it shows the
// title and the note the lock is there to cover (docs/locks.md, _what a lock takes with
// it_). The form itself is out of scope here; the fields are stood in for.

let mockLocked = new Set<string>();
let mockLink: LinkItem | undefined;

jest.mock('@stxapps/expo-react', () => ({
  linkIdOf: () => 'a',
  readExtraction: jest.fn(),
  readFileUri: jest.fn(),
  readLinkById: () => Promise.resolve(mockLink),
  resizeImage: jest.fn(),
  useLinkMutations: () => ({ update: jest.fn(), saveCustomImage: jest.fn() }),
  useLiveRead: () => undefined,
  useLocks: () => ({ isListLocked: (id: string) => mockLocked.has(id) }),
  warnIfNotSwept: jest.fn(),
}));
jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock('../../components/ui/sheet', () => {
  const { Text: RNText, View } = jest.requireActual('react-native');
  return {
    Sheet: ({
      title,
      hidden,
      children,
    }: {
      title: string;
      hidden?: boolean;
      children: React.ReactNode;
    }) => (
      <View style={hidden ? { display: 'none' } : undefined}>
        <RNText>{title}</RNText>
        {children}
      </View>
    ),
  };
});
jest.mock('../../components/links/list-select', () => ({ ListSelect: () => null }));
jest.mock('../../components/links/tags-field', () => ({ TagsField: () => null }));
jest.mock('../../lib/use-focused-field-reveal', () => ({
  useFocusedFieldReveal: () => ({ scrollRef: { current: null } }),
}));

const onClose = jest.fn();
const target = { linkId: 'a' };
const panel = () => (
  <>
    <Text>list</Text>
    <LinkEditPanel target={target} onClose={onClose} />
  </>
);

beforeEach(() => {
  mockLocked = new Set();
  mockLink = {
    path: 'links/a.enc',
    listId: 'private',
    tagIds: [],
    url: 'https://a.example/',
  } as unknown as LinkItem;
  onClose.mockClear();
});

// Hidden, never closed: the auto-relock lands on someone who left for a minute to copy
// something into the note, and closing threw the note away.
test('is hidden while the link’s list is locked, and comes back with its draft', async () => {
  const view = await render(panel());
  await act(async () => undefined); // the one-shot read of the link
  await fireEvent.changeText(screen.getByLabelText('Note'), 'half a thought');

  mockLocked = new Set(['private']);
  await view.rerender(panel());
  expect(screen.queryByText('Edit link')).toBeNull();
  expect(onClose).not.toHaveBeenCalled();

  mockLocked = new Set();
  await view.rerender(panel());
  expect(screen.getByText('Edit link')).toBeTruthy();
  expect(screen.getByLabelText('Note').props.value).toBe('half a thought');
});

test('stays open when another list locks', async () => {
  const view = await render(panel());
  await act(async () => undefined);
  mockLocked = new Set(['other']);
  await view.rerender(panel());

  expect(screen.getByText('Edit link')).toBeTruthy();
  expect(onClose).not.toHaveBeenCalled();
});

test('closes for a link that is gone', async () => {
  mockLink = undefined;
  await render(panel());
  await act(async () => undefined);
  expect(onClose).toHaveBeenCalledTimes(1);
});
