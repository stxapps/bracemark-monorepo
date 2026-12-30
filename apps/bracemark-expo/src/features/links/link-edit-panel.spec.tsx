import * as React from 'react';
import { Text } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

import type { LinkItem } from '@stxapps/expo-react';

import { LinkEditPanel, type UnsavedLinkEdits } from './link-edit-panel';

// Two rules. An open editor is not shown past its list's lock. The sheet is drawn over
// the list, so the rows leaving (use-links) changes nothing about it, and it shows the
// title and the note the lock is there to cover (docs/locks.md, _what a lock takes with
// it_). And what it held is not lost when it goes away unasked (docs/editors.md, invariant
// 3; web's link-edit-dialog.spec is the twin). The pickers are stood in for.

let mockLocked = new Set<string>();
let mockLink: LinkItem | undefined;
const mockUpdate = jest.fn();

jest.mock('@stxapps/expo-react', () => ({
  linkIdOf: () => 'a',
  readExtraction: jest.fn(),
  readFileUri: jest.fn(),
  readLinkById: () => Promise.resolve(mockLink),
  resizeImage: jest.fn(),
  useLinkMutations: () => ({ update: mockUpdate, saveCustomImage: jest.fn() }),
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
      notice,
      hidden,
      footer,
      children,
    }: {
      title: string;
      notice?: string;
      hidden?: boolean;
      footer: React.ReactNode;
      children: React.ReactNode;
    }) => (
      <View style={hidden ? { display: 'none' } : undefined}>
        <RNText>{title}</RNText>
        {notice ? <RNText>{notice}</RNText> : null}
        {children}
        {footer}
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
let unsaved: UnsavedLinkEdits;
const panel = () => (
  <>
    <Text>list</Text>
    <LinkEditPanel target={target} unsaved={unsaved} onClose={onClose} />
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
  unsaved = new Map();
  mockUpdate.mockReset().mockResolvedValue(undefined);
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

describe('an editor that went away unasked', () => {
  const RESTORED = /unsaved changes from before/;
  const link = (id: string, fields: Partial<LinkItem> = {}) =>
    ({ ...mockLink, path: `links/${id}.enc`, ...fields }) as LinkItem;
  const at = (id: string | null) => (
    <LinkEditPanel target={id ? { linkId: id } : null} unsaved={unsaved} onClose={onClose} />
  );
  async function open() {
    const view = await render(at(null));
    return async (next: LinkItem | null) => {
      mockLink = next ?? undefined;
      await view.rerender(at(next && next.path));
      await act(async () => undefined); // the one-shot read of the link
    };
  }
  const note = () => screen.getByLabelText('Note').props.value;

  test('gives its draft back after another link was edited, and says so', async () => {
    const a = link('a');
    const b = link('b');
    const edit = await open();
    await edit(a);
    await fireEvent.changeText(screen.getByLabelText('Note'), 'half a thought');

    await edit(b);
    expect(note()).toBe('');
    expect(screen.queryByText(RESTORED)).toBeNull();

    await edit(a);
    expect(note()).toBe('half a thought');
    expect(screen.getByText(RESTORED)).toBeTruthy();
  });

  test('gives back only what was changed', async () => {
    const newer = link('a', { customTitle: 'Newer title' });
    const older = link('a', { customTitle: 'Old title' });
    const edit = await open();
    await edit(older);
    await fireEvent.changeText(screen.getByLabelText('Note'), 'half a thought');
    await edit(null);

    await edit(newer);
    expect(screen.getByLabelText('Title').props.value).toBe('Newer title');
    await fireEvent.press(screen.getByText('Save'));
    expect(mockUpdate).toHaveBeenCalledWith(newer, { note: 'half a thought' });
  });

  test.each(['Cancel', 'Save'])('has nothing to give back after %s', async (button) => {
    const a = link('a');
    const edit = await open();
    await edit(a);
    await fireEvent.changeText(screen.getByLabelText('Note'), 'half a thought');
    await fireEvent.press(screen.getByText(button));
    expect(onClose).toHaveBeenCalledTimes(1);
    await edit(null);

    await edit(a);
    expect(note()).toBe('');
  });
});
