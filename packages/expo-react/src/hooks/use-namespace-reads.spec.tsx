// The small live reads — lists, tags, the settings blobs — keep their identity
// across a re-run that changed nothing. The change signal is per table, so every
// `items` write re-runs them: a pull, each preview image landing, each extraction.
// Their decode is memoized now (queries.ts, `cachedEntity`), but each read still
// returns a fresh array, and fresh objects for a system list not yet stored
// (`mergeSystemLists`) or an id fixed from its path (`…WithPathId`), so only
// `equals` keeps the identity. Without `equals`, each such write rebuilt the sidebar's trees and
// the links pane's tag and list name maps, which ride in FlashList's `extraData`,
// and re-rendered every mounted row (docs/client-queries.md, _the expo port_,
// **a re-run that changed nothing keeps its identity**). A spec that mocks these
// hooks can't see it — main.spec.tsx's mock hands back one tree by construction —
// so it is pinned here, against reads that return fresh objects as the real ones do.

import { act, renderHook, waitFor } from '@testing-library/react-native';

import { DB_NAME } from '../data/db';
import { useLists } from './use-lists';
import { useSettings } from './use-settings';
import { useTags } from './use-tags';

const mockListeners: ((event: {
  databaseName: string;
  databaseFilePath: string;
  tableName: string;
}) => void)[] = [];

jest.mock('expo-sqlite', () => ({
  addDatabaseChangeListener: (listener: (typeof mockListeners)[number]) => {
    mockListeners.push(listener);
    return { remove: () => undefined };
  },
}));

// Fresh objects on every call, as a real decode is. `mockListName` lets a case
// make a write that DID change something.
let mockListName = 'Work';
jest.mock('../data/queries', () => ({
  readLists: async () => [
    { id: 'my-list', name: 'My List', rank: 'a0', path: 'lists/my-list.enc' },
    { id: 'work', name: mockListName, rank: 'a1', path: 'lists/work.enc' },
  ],
  readTags: async () => [{ id: 'read', name: 'Read later', rank: 'a0', path: 'tags/read.enc' }],
  readSettingsGeneral: async () => ({ theme: { mode: 'system' }, deviceExtractionMode: 'saves' }),
  readSettingsLayout: async () => ({ linksLayout: 'list' }),
}));
jest.mock('../data/local-settings-store', () => ({
  getLocalSettings: async () => ({ themeSource: 'sync' }),
}));

function writeItems(): void {
  for (const listener of mockListeners) {
    listener({
      databaseName: 'main',
      databaseFilePath: `/data/user/0/com.bracemark.app/databases/${DB_NAME}`,
      tableName: 'items',
    });
  }
}

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

beforeEach(() => {
  mockListeners.length = 0;
  mockListName = 'Work';
});

it('keeps the list tree when an items write changed no list', async () => {
  const { result } = await renderHook(() => useLists());
  await waitFor(() => expect(result.current.length).toBeGreaterThan(1));
  const tree = result.current;

  await act(() => writeItems());
  await settle();

  expect(result.current).toBe(tree);
});

it('rebuilds the list tree when a list did change', async () => {
  const { result } = await renderHook(() => useLists());
  await waitFor(() => expect(result.current.length).toBeGreaterThan(1));
  const tree = result.current;

  mockListName = 'Play';
  await act(() => writeItems());
  await settle();

  expect(result.current).not.toBe(tree);
  expect(result.current.some((node) => node.item.name === 'Play')).toBe(true);
});

it('keeps the tag tree when an items write changed no tag', async () => {
  const { result } = await renderHook(() => useTags());
  await waitFor(() => expect(result.current).toHaveLength(1));
  const tree = result.current;

  await act(() => writeItems());
  await settle();

  expect(result.current).toBe(tree);
});

it('keeps the layout options and theme when an items write changed no setting', async () => {
  const { result } = await renderHook(() => useSettings());
  await settle();
  await settle();
  const { layoutOptions, theme, keepOnSave } = result.current;

  await act(() => writeItems());
  await settle();

  expect(result.current.layoutOptions).toBe(layoutOptions);
  expect(result.current.theme).toBe(theme);
  expect(result.current.keepOnSave).toBe(keepOnSave);
});
