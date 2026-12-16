import { useEffect } from 'react';
import { act, renderHook } from '@testing-library/react-native';

import type { LinkItem, LinksResult } from '@stxapps/expo-react';
import { emptyQuery } from '@stxapps/shared';

import { useLinks } from './use-links';

let mockQuery = emptyQuery();
let mockLocked = new Set<string>();
let mockNonce = 0;
let mockRows: LinkItem[] = [];
let mockRefresh: () => Promise<void>;
let mockBlockRead: Promise<void> | undefined;

jest.mock('@stxapps/expo-react', () => ({
  excludeLists: (jest.requireActual('@stxapps/shared') as typeof import('@stxapps/shared'))
    .excludeLists,
  useLocks: () => ({ lockedListIds: mockLocked }),
  useSync: () => ({ localWriteNonce: mockNonce }),
  // The measurement probe's view hooks, no-ops in any build without the probe.
  noteViewChanged: () => undefined,
  noteViewShown: () => undefined,
  readLinks: async (query: LinksResult['query'], limit: number) => {
    const links = mockRows;
    await mockBlockRead;
    return { links, query, limit, total: links.length, pinnedCount: 0, hasMore: false };
  },
  // Control when a live read starts and resolves; holds and pauses have their
  // own hook tests. This pins what the links screen does with a delayed result.
  useLiveRead: (read: () => Promise<unknown>, deps: unknown[]) => {
    const react = jest.requireActual('react') as typeof import('react');
    const [value, setValue] = react.useState<unknown>();
    react.useEffect(() => {
      mockRefresh = async () => setValue(await read());
      void mockRefresh();
    }, deps);
    return value;
  },
}));
jest.mock('./page-provider', () => ({ useLinksPage: () => ({ query: mockQuery }) }));
jest.mock('./view-state-provider', () => ({ useLinksViewState: () => ({ engaged: true }) }));

const rows = (title: string) => [
  { path: 'links/a.enc', customTitle: title, updatedAt: mockNonce + 1 } as LinkItem,
];

beforeEach(() => {
  jest.useFakeTimers();
  mockQuery = emptyQuery();
  mockLocked = new Set();
  mockNonce = 0;
  mockRows = rows('Original');
  mockBlockRead = undefined;
});
afterEach(() => jest.useRealTimers());

async function mount() {
  const commits: ReturnType<typeof useLinks>[] = [];
  const view = await renderHook(() => {
    const value = useLinks();
    useEffect(() => {
      commits.push(value);
    });
    return value;
  });
  await act(async () => undefined);
  return { ...view, commits };
}

it.each([2100, 60_000])(
  'promotes a local edit when the read resumes after %i ms',
  async (delay) => {
    const { result, rerender, commits } = await mount();
    mockNonce++;
    mockRows = rows('Edited');
    await rerender(undefined);
    await act(() => jest.advanceTimersByTime(delay));
    const before = commits.length;
    await act(async () => mockRefresh());
    expect(result.current.links[0].customTitle).toBe('Edited');
    expect(commits.slice(before).some((value) => value.hasPending)).toBe(false);

    // Acknowledging that edit must not disable staging for subsequent remote changes.
    await act(() => jest.advanceTimersByTime(3000));
    mockRows = [{ ...mockRows[0], customTitle: 'Remote', updatedAt: 99 }];
    await act(async () => mockRefresh());
    expect(result.current.links[0].customTitle).toBe('Edited');
    expect(result.current.hasPending).toBe(true);
  },
);

it('does not acknowledge an edit with a read that started before it', async () => {
  const { result, rerender } = await mount();
  let finish!: () => void;
  mockBlockRead = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const stale = mockRefresh();
  mockNonce++;
  mockRows = rows('Edited');
  await rerender(undefined);
  await act(() => jest.advanceTimersByTime(3000));
  await act(async () => {
    finish();
    await stale;
  });
  expect(result.current.links[0].customTitle).toBe('Original');
  mockBlockRead = undefined;
  await act(async () => mockRefresh());
  expect(result.current.links[0].customTitle).toBe('Edited');
  expect(result.current.hasPending).toBe(false);
});

// A preview landing (an extraction's title or image) moves no row, so it repaints
// under a scrolled reader instead of waiting for the top or the next page — and the
// pill, blind to those fields, never offered it (docs/client-queries.md, _the staged
// snapshot rule_). `engaged` is true throughout this file.
it('applies a preview that lands while engaged, without the pill', async () => {
  const { result, commits } = await mount();
  await act(() => jest.advanceTimersByTime(3000)); // past any grace window
  mockRows = [{ ...mockRows[0], title: 'Extracted title', imageId: 'img' } as LinkItem];
  const before = commits.length;
  await act(async () => mockRefresh());
  expect(result.current.links[0]).toMatchObject({ title: 'Extracted title', imageId: 'img' });
  expect(commits.slice(before).some((value) => value.hasPending)).toBe(false);

  // A row-level change in the same result still stages behind the pill.
  mockRows = [{ ...mockRows[0], title: 'Newer', updatedAt: 99 } as LinkItem];
  await act(async () => mockRefresh());
  expect(result.current.links[0]).toMatchObject({ title: 'Extracted title' });
  expect(result.current.hasPending).toBe(true);
});

// The row key's namespace (main.tsx, above `keyExtractor`): FlashList anchors on
// that key, so `viewId` has to change in the very commit that swaps the rows for
// another view's, and in no other. Early, and the old rows lose their anchor
// under a reader for the length of the read; late, the new rows anchor on the
// old view's row and the list jumps; and a change for anything short of a new
// view takes away the position the anchor is there to hold.
describe('viewId', () => {
  it("moves with the new view's rows, not with the request for them", async () => {
    const { result, rerender } = await mount();
    const before = result.current.viewId;

    let finish!: () => void;
    mockBlockRead = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mockQuery = emptyQuery();
    mockRows = rows('Next view');
    await rerender(undefined);
    await act(async () => undefined);
    expect(result.current.links[0].customTitle).toBe('Original');
    expect(result.current.viewId).toBe(before);

    await act(async () => {
      finish();
      await mockBlockRead;
    });
    await act(async () => undefined);
    expect(result.current.links[0].customTitle).toBe('Next view');
    expect(result.current.viewId).not.toBe(before);
  });

  it('holds across a page of Show more', async () => {
    const { result } = await mount();
    const before = result.current.viewId;

    mockRows = rows('Longer page');
    await act(async () => result.current.showMore());
    await act(async () => undefined);
    expect(result.current.links[0].customTitle).toBe('Longer page');
    expect(result.current.viewId).toBe(before);
  });

  it('holds when a list locks, which re-reads the same view', async () => {
    const { result, rerender } = await mount();
    const before = result.current.viewId;

    mockLocked = new Set(['seed-list-00']);
    mockRows = rows('Fewer rows');
    await rerender(undefined);
    await act(async () => undefined);
    expect(result.current.links[0].customTitle).toBe('Fewer rows');
    expect(result.current.viewId).toBe(before);
  });
});

// A list that locks while its rows are on screen — by hand, or the relock after a
// minute in the background — leaves the screen in the commit that locks it, not
// when the read for the new query lands, which a search can take seconds to do
// (docs/locks.md, _the enforcement edge_).
it('drops a list’s rows the moment it locks, before the new read lands', async () => {
  mockRows = [
    { path: 'links/s.enc', listId: 'secret', updatedAt: 1 } as LinkItem,
    { path: 'links/o.enc', listId: 'open', updatedAt: 1 } as LinkItem,
  ];
  const { result, rerender, commits } = await mount();
  expect(result.current.links.map((l) => l.path)).toEqual(['links/s.enc', 'links/o.enc']);

  // The read for the locked query never finishes during the test.
  mockBlockRead = new Promise<void>(() => undefined);
  mockLocked = new Set(['secret']);
  const before = commits.length;
  await rerender(undefined);
  await act(async () => undefined);

  expect(commits.length).toBeGreaterThan(before);
  for (const value of commits.slice(before)) {
    expect(value.links.map((l) => l.path)).toEqual(['links/o.enc']);
    expect(value.total).toBeUndefined();
  }
});
