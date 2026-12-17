import * as React from 'react';
import { Text } from 'react-native';
import { act, render, screen } from '@testing-library/react-native';

import type { LinkItem } from '@stxapps/expo-react';

import { LinkEditPanel } from './link-edit-panel';

// One rule: an open editor does not outlive its list's lock. The sheet is drawn over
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
  const { Text: RNText } = jest.requireActual('react-native');
  return { Sheet: ({ title }: { title: string }) => <RNText>{title}</RNText> };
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

test('closes when the link’s list locks', async () => {
  const view = await render(panel());
  await act(async () => undefined); // the one-shot read of the link
  expect(screen.getByText('Edit link')).toBeTruthy();
  expect(onClose).not.toHaveBeenCalled();

  mockLocked = new Set(['private']);
  await view.rerender(panel());

  expect(screen.queryByText('Edit link')).toBeNull();
  expect(onClose).toHaveBeenCalledTimes(1);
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
