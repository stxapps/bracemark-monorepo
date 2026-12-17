import * as React from 'react';
import { act, render } from '@testing-library/react-native';

import type { LinkView } from '@stxapps/expo-react';
import { DEFAULT_LIST_ID, type LinkQuery } from '@stxapps/shared';

import type { Selection } from './page-provider';
import {
  LinksViewStateProvider,
  useLinksViewActions,
  useLinksViewState,
} from './view-state-provider';

let mockQuery: LinkQuery = {} as LinkQuery;
let mockSelection: Selection = { kind: 'all' };
const mockSetSimpleQuery = jest.fn();
const NONE_LOCKED: ReadonlySet<string> = new Set();
let mockLockedListIds = NONE_LOCKED;

jest.mock('@stxapps/expo-react', () => ({
  useLocks: () => ({ lockedListIds: mockLockedListIds }),
}));

jest.mock('./page-provider', () => ({
  useLinksPage: () => ({
    query: mockQuery,
    selection: mockSelection,
    setSimpleQuery: mockSetSimpleQuery,
  }),
}));

const link = (path: string) => ({ path, id: path }) as unknown as LinkView;
const A = link('a');
const B = link('b');
const C = link('c');
const ROWS = [A, B, C];

let api: ReturnType<typeof useLinksViewState>;

function Probe() {
  api = useLinksViewState();
  return null;
}

async function mount() {
  const view = await render(
    <LinksViewStateProvider>
      <Probe />
    </LinksViewStateProvider>,
  );
  return {
    ...view,
    rerenderPage: () =>
      view.rerender(
        <LinksViewStateProvider>
          <Probe />
        </LinksViewStateProvider>,
      ),
  };
}

const selectedPaths = () => [...api.selectedLinks.keys()].sort();

beforeEach(() => {
  mockQuery = { lists: { any: [], none: [] } } as unknown as LinkQuery;
  mockSelection = { kind: 'all' };
  mockLockedListIds = NONE_LOCKED;
  mockSetSimpleQuery.mockClear();
});

describe('engagement', () => {
  test('starts idle and returns to idle when scrolling returns to the top', async () => {
    await mount();
    expect(api.engaged).toBe(false);

    await act(() => api.setScrolled(true));
    expect(api.engaged).toBe(true);

    await act(() => api.setScrolled(false));
    expect(api.engaged).toBe(false);
  });

  test.each<[string, () => void]>([
    ['a row overlay is open', () => api.setMenuOpen(true)],
    ['a permanent delete is being confirmed', () => api.requestDestroy([A])],
    ['the bulk tags dialog is open', () => api.requestRetag([A])],
    ['bulk edit is active', () => api.enterBulkEdit()],
  ])('holds background results while %s', async (_label, engage) => {
    await mount();
    await act(engage);

    expect(api.engaged).toBe(true);
  });

  test('stays engaged until every open overlay has closed', async () => {
    await mount();
    await act(() => api.setMenuOpen(true));
    await act(() => api.setMenuOpen(true));
    await act(() => api.setMenuOpen(false));
    expect(api.engaged).toBe(true);

    await act(() => api.setMenuOpen(false));
    expect(api.engaged).toBe(false);
  });

  test('does not bank negative overlay counts from stray closes', async () => {
    await mount();
    await act(() => api.setMenuOpen(false));
    await act(() => api.setMenuOpen(false));
    expect(api.engaged).toBe(false);

    await act(() => api.setMenuOpen(true));
    expect(api.engaged).toBe(true);
  });
});

test.each<[string, () => void, () => unknown]>([
  ['destroy', () => api.requestDestroy([]), () => api.destroying],
  ['retag', () => api.requestRetag([]), () => api.retagging],
])('ignores an empty %s request', async (_label, request, read) => {
  await mount();
  await act(request);

  expect(read()).toBeNull();
  expect(api.engaged).toBe(false);
});

describe('search visibility', () => {
  test('shows when explicitly opened', async () => {
    await mount();
    expect(api.searchVisible).toBe(false);

    await act(() => api.setSearchOpen(true));
    expect(api.searchVisible).toBe(true);
  });

  test('force-shows for a committed search with no simple selection', async () => {
    mockSelection = { kind: 'none' };
    await mount();

    expect(api.searchOpen).toBe(false);
    expect(api.searchVisible).toBe(true);
  });

  test('stays open when an advanced search still projects to one list', async () => {
    const { rerenderPage } = await mount();
    await act(() => api.setSearchOpen(true));

    mockSelection = { kind: 'list', id: 'reading' };
    await act(rerenderPage);

    expect(api.searchVisible).toBe(true);
  });
});

// Every exit from a committed search runs `restorePreSearch` — the topbar's
// toggle, Android back, the box's ✕, and Enter on an emptied box. What it must
// never do is what the ✕ used to: commit an empty query, which silently moved
// the user to My List and left the view they were on reachable only by
// re-navigating the drawer (the search is simple again, so the toggle no longer
// has one to leave).
describe('leaving a search', () => {
  const search = async (rerenderPage: () => void) => {
    mockSelection = { kind: 'none' };
    await act(rerenderPage);
  };

  test('returns to the view the search was run from', async () => {
    mockSelection = { kind: 'tag', id: 'rust' };
    const { rerenderPage } = await mount();
    await search(rerenderPage);

    await act(() => api.restorePreSearch());

    expect(mockSetSimpleQuery).toHaveBeenCalledWith({ kind: 'tag', id: 'rust' });
  });

  // The bar force-shows for a committed search nobody opened it for (a back
  // gesture into a `?text=` URL), so the restore target cannot come from the
  // toggle — it is tracked as the views go by.
  test('remembers a view the search bar was never opened over', async () => {
    mockSelection = { kind: 'list', id: 'reading' };
    const { rerenderPage } = await mount();
    await search(rerenderPage);

    await act(() => api.restorePreSearch());

    expect(mockSetSimpleQuery).toHaveBeenCalledWith({ kind: 'list', id: 'reading' });
  });

  test('holds the remembered view for the whole search, not just its first frame', async () => {
    mockSelection = { kind: 'list', id: 'reading' };
    const { rerenderPage } = await mount();
    await search(rerenderPage);
    await act(rerenderPage);
    await act(rerenderPage);

    await act(() => api.restorePreSearch());

    expect(mockSetSimpleQuery).toHaveBeenCalledWith({ kind: 'list', id: 'reading' });
  });

  // A cold mount straight into a search URL: there is no earlier view, so the
  // default inbox is the only honest destination.
  test('falls back to the default inbox with no earlier view to return to', async () => {
    mockSelection = { kind: 'none' };
    await mount();

    await act(() => api.restorePreSearch());

    expect(mockSetSimpleQuery).toHaveBeenCalledWith({ kind: 'list', id: DEFAULT_LIST_ID });
  });

  // Typing into the box over a plain list view and clearing it again commits
  // nothing — so it must not navigate either.
  test('does nothing when no search is committed', async () => {
    mockSelection = { kind: 'list', id: 'reading' };
    await mount();

    await act(() => api.restorePreSearch());

    expect(mockSetSimpleQuery).not.toHaveBeenCalled();
  });
});

describe('bulk edit', () => {
  test('toggles a link in and back out of the selection', async () => {
    await mount();
    await act(() => api.enterBulkEdit());
    await act(() => api.toggleSelected(A));
    expect(selectedPaths()).toEqual(['a']);

    await act(() => api.toggleSelected(A));
    expect(selectedPaths()).toEqual([]);
  });

  test('selects and clears the displayed set without exiting the mode', async () => {
    await mount();
    await act(() => api.enterBulkEdit());
    await act(() => api.toggleSelected(A));
    await act(() => api.selectAll(ROWS));
    expect(selectedPaths()).toEqual(['a', 'b', 'c']);

    await act(() => api.clearSelected());
    expect(selectedPaths()).toEqual([]);
    expect(api.bulkEditing).toBe(true);
  });

  test('clears the selected snapshots when the mode exits', async () => {
    await mount();
    await act(() => api.enterBulkEdit());
    await act(() => api.toggleSelected(A));
    await act(() => api.exitBulkEdit());

    expect(api.bulkEditing).toBe(false);
    expect(selectedPaths()).toEqual([]);
  });

  test('exits and clears when navigation changes the page query', async () => {
    const { rerenderPage } = await mount();
    await act(() => api.enterBulkEdit());
    await act(() => api.toggleSelected(A));

    mockQuery = { lists: { any: ['other'], none: [] } } as unknown as LinkQuery;
    await act(rerenderPage);

    expect(api.bulkEditing).toBe(false);
    expect(selectedPaths()).toEqual([]);
  });

  test('survives an ordinary rerender of the same page', async () => {
    const { rerenderPage } = await mount();
    await act(() => api.enterBulkEdit());
    await act(() => api.toggleSelected(A));
    await act(rerenderPage);

    expect(api.bulkEditing).toBe(true);
    expect(selectedPaths()).toEqual(['a']);
  });
});

// Web's spec has the reasoning. Here the lock is usually the auto-relock, on a phone
// that may have changed hands: the bar acts on the selection, not on the rows.
describe('when a list locks', () => {
  const filed = (path: string, listId: string) =>
    ({ path, id: path, listId }) as unknown as LinkView;
  const OPEN = filed('open', 'inbox');
  const SECRET = filed('secret', 'private');

  test('drops its links from the selection, in the same commit, and for good', async () => {
    const commits: [locked: number, selected: string[]][] = [];
    function Recorder() {
      const { selectedLinks } = useLinksViewState();
      React.useLayoutEffect(() => {
        commits.push([mockLockedListIds.size, [...selectedLinks.keys()]]);
      });
      return null;
    }
    const tree = () => (
      <LinksViewStateProvider>
        <Probe />
        <Recorder />
      </LinksViewStateProvider>
    );
    const view = await render(tree());
    await act(() => api.enterBulkEdit());
    await act(() => api.selectAll([OPEN, SECRET]));

    mockLockedListIds = new Set(['private']);
    await view.rerender(tree());
    expect(commits.filter(([locked]) => locked > 0).map(([, s]) => s)).toEqual([['open']]);
    expect(api.bulkEditing).toBe(true);

    mockLockedListIds = NONE_LOCKED;
    await view.rerender(tree());
    expect(selectedPaths()).toEqual(['open']);
  });

  test.each<[string, () => void, () => unknown]>([
    ['a delete', () => api.requestDestroy([OPEN, SECRET]), () => api.destroying],
    ['the tags dialog', () => api.requestRetag([OPEN, SECRET]), () => api.retagging],
  ])('closes %s that holds one of them', async (_name, open, read) => {
    const { rerenderPage } = await mount();
    await act(open);
    expect(read()).not.toBeNull();
    mockLockedListIds = new Set(['private']);
    await act(rerenderPage);
    expect(read()).toBeNull();
  });

  test('leaves everything else alone', async () => {
    const { rerenderPage } = await mount();
    await act(() => api.enterBulkEdit());
    await act(() => api.selectAll([OPEN]));
    await act(() => api.requestDestroy([OPEN]));
    const before = api.selectedLinks;
    mockLockedListIds = new Set(['private']);
    await act(rerenderPage);
    expect(api.selectedLinks).toBe(before);
    expect(api.destroying).toEqual([OPEN]);
  });
});

test.each([
  ['useLinksViewState', () => useLinksViewState()],
  ['useLinksViewActions', () => useLinksViewActions()],
])('%s rejects reads outside its provider', async (_name, useHook) => {
  function OutsideProbe() {
    useHook();
    return null;
  }
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  await expect(render(<OutsideProbe />)).rejects.toThrow(
    /must be used within a LinksViewStateProvider/,
  );

  errorSpy.mockRestore();
});
