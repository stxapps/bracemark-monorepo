/**
 * @jest-environment jsdom
 */
// Three hooks the layouts and their virtualized rows share, and each one's
// failure lands somewhere other than where the bug is.
//
//   useEngagedOpen — an overlay that unmounts WHILE OPEN (a layout switch, a row
//     scrolling out of a virtualized window, a sync taking the row away) never
//     gets its close handler called, so its increment is never released and
//     `engaged` is pinned true for the life of the page. From then on every
//     background sync stages behind the refresh pill and the list stops
//     repainting — with no error, and nothing on screen pointing at a row menu
//     that closed minutes ago. The count is SHARED, which is also why a repeated
//     same-state call must be a no-op: a stray close would decrement another
//     overlay's increment.
//
//   useReportDisplayedLinkPaths — this is what the automatic-extraction loop
//     drains, so over-reporting means fetching pages the user never looked at,
//     and reporting the whole loaded page instead of the displayed window
//     re-scans thousands of paths on every probe re-run. The debounce is the
//     load-bearing part: virtual scrolling moves the window every frame, and a
//     fast scroll must not report every window it flew past.
//
//   useScrollTopOnQuery — not cosmetic. `useLinks` resets the page to PAGE_SIZE
//     on the same change, so a carried-over offset from a deeply paged view
//     exceeds the new content height, the browser clamps it to the maximum, and
//     the user lands at the BOTTOM of a list they never scrolled — which
//     immediately satisfies the layouts' infinite-scroll effect and pages it
//     further. It keys on the query IDENTITY, not on `selection`, because
//     selection holds still across two different searches and doesn't move at
//     all for a sort change, which reorders every row.
//
//   useRemeasureHoldingAnchor — an option change, or a card grid's new column
//     count, drops every measured height, and the rows above the viewport fall back
//     to their estimates. Unheld, the rows on screen jumped by the sum of those
//     estimate errors in one frame (the render leg read 980 px for one title-lines
//     change). What fails silently is the hold itself: the row on screen must stay
//     put, follow its LINK into whichever grid row it lands in, and still land when
//     the first write was clamped by a sized box that hadn't grown yet.
//
//   useRestoreReturnRow — the reader's ✕ and Back come back to a links tree that
//     was unmounted, so the view returns at its top and first page. The hook pages
//     until the link the reader showed is loaded and scrolls it into view, once.
//     What fails silently is every way it could keep going: hunting a trashed
//     link through the whole library, jumping the pane after the user has taken
//     the scroll, or restoring in a view the link was never opened from.

import { Activity, useState } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import { act, render } from '@testing-library/react';

import type { LinkQuery } from '@stxapps/shared';
import type { LinkView } from '@stxapps/web-react';

import {
  useEngagedOpen,
  useRemeasureHoldingAnchor,
  useReportDisplayedLinkPaths,
  useRestoreReturnRow,
  useScrolledFlag,
  useScrollTopOnQuery,
} from './hooks';

import { recordReturnRow } from '@/lib/links-return';

const setMenuOpen = jest.fn();
const setScrolled = jest.fn();
const reportDisplayedLinkPaths = jest.fn();

let mockQuery: LinkQuery = {} as LinkQuery;

jest.mock('../../_contexts/view-state-provider', () => ({
  useLinksViewState: () => ({ setMenuOpen, setScrolled }),
}));

jest.mock('../../_contexts/page-provider', () => ({
  useLinksPage: () => ({ query: mockQuery }),
}));

jest.mock('@stxapps/web-react', () => ({
  useLinkPreviews: () => ({ reportDisplayedLinkPaths }),
  useTags: () => [],
}));

let mockSearch = '';

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

const rowsOf = (...paths: string[]) => paths.map((path) => ({ path }) as unknown as LinkView);

beforeEach(() => {
  jest.useFakeTimers();
  setMenuOpen.mockClear();
  setScrolled.mockClear();
  reportDisplayedLinkPaths.mockClear();
  mockQuery = {} as LinkQuery;
});

afterEach(() => {
  jest.useRealTimers();
});

describe('useEngagedOpen', () => {
  let api: ReturnType<typeof useEngagedOpen>;

  function Probe() {
    api = useEngagedOpen();
    return null;
  }

  it('reports an open overlay into the shared count and back out', () => {
    render(<Probe />);
    expect(api[0]).toBe(false);

    act(() => api[1](true));
    expect(api[0]).toBe(true);
    expect(setMenuOpen).toHaveBeenCalledWith(true);

    act(() => api[1](false));
    expect(api[0]).toBe(false);
    expect(setMenuOpen).toHaveBeenLastCalledWith(false);
    expect(setMenuOpen).toHaveBeenCalledTimes(2);
  });

  // Radix fires onOpenChange more than once for a single interaction. The count
  // is shared, so the second call must not decrement someone else's increment.
  it('ignores a repeated call in the state it is already in', () => {
    render(<Probe />);

    act(() => api[1](true));
    act(() => api[1](true));
    expect(setMenuOpen).toHaveBeenCalledTimes(1);

    act(() => api[1](false));
    act(() => api[1](false));
    expect(setMenuOpen).toHaveBeenCalledTimes(2);
  });

  it('ignores a close with nothing open', () => {
    render(<Probe />);
    act(() => api[1](false));
    expect(setMenuOpen).not.toHaveBeenCalled();
  });

  // The leak. A virtualized row can take its own menu away, and no close handler
  // runs when it does.
  it('releases the count when it unmounts while still open', () => {
    const view = render(<Probe />);
    act(() => api[1](true));
    setMenuOpen.mockClear();

    view.unmount();
    expect(setMenuOpen).toHaveBeenCalledWith(false);
  });

  // A relock runs the cleanup with the overlay still open (docs/locks.md, _a relock hides,
  // and gives back_). Not taken back on unlock, the close that follows would release
  // another overlay's count.
  it('takes the count back when a relock gives the open overlay back', () => {
    const tree = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <Probe />
      </Activity>
    );
    const view = render(tree('visible'));
    act(() => api[1](true));
    setMenuOpen.mockClear();

    // The net, not the calls: StrictMode runs the effect twice on the way back.
    const net = () => setMenuOpen.mock.calls.reduce((n: number, [open]) => n + (open ? 1 : -1), 0);
    view.rerender(tree('hidden'));
    expect(net()).toBe(-1);
    view.rerender(tree('visible'));
    expect(net()).toBe(0);
  });

  it('releases nothing when it unmounts closed', () => {
    const view = render(<Probe />);
    act(() => api[1](true));
    act(() => api[1](false));
    setMenuOpen.mockClear();

    view.unmount();
    expect(setMenuOpen).not.toHaveBeenCalled();
  });
});

describe('useScrolledFlag', () => {
  // The scroller a relock gives back is where the person left it. Reported as "at the
  // top", a sync would repaint the rows under them. Held in state off a real ref, as the
  // layouts hold it: hiding detaches the ref, so the element comes back a commit late, and
  // a scroller handed in from outside the tree passes without ever meeting that.
  it('reads the scroller it is given back, rather than assuming the top', async () => {
    jest.useRealTimers();
    function Probe() {
      const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
      useScrolledFlag(scrollEl);
      return <div ref={setScrollEl} data-testid="scroller" />;
    }
    const tree = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <Probe />
      </Activity>
    );
    const view = render(tree('visible'));
    expect(setScrolled).toHaveBeenLastCalledWith(false);

    view.getByTestId('scroller').scrollTop = 1500;
    // Async, so the hidden tree has rendered with its ref gone, as it has by any unlock.
    await act(async () => view.rerender(tree('hidden')));
    expect(setScrolled).toHaveBeenLastCalledWith(false);
    await act(async () => view.rerender(tree('visible')));
    expect(setScrolled).toHaveBeenLastCalledWith(true);
  });
});

describe('useReportDisplayedLinkPaths', () => {
  function Probe({
    links,
    startIndex,
    endIndex,
  }: {
    links: LinkView[];
    startIndex: number;
    endIndex: number;
  }) {
    useReportDisplayedLinkPaths(links, startIndex, endIndex);
    return null;
  }

  const settle = () => act(() => void jest.advanceTimersByTime(300));

  it('reports only the displayed window, inclusive of both ends', () => {
    render(<Probe links={rowsOf('a', 'b', 'c', 'd', 'e')} startIndex={1} endIndex={3} />);
    settle();
    expect(reportDisplayedLinkPaths).toHaveBeenCalledWith(['b', 'c', 'd']);
  });

  // The whole reason for the debounce: a fast scroll moves the window every
  // frame, and only where the user SETTLES should reach the extraction loop.
  it('reports where the scroll settles, not every window it flew past', () => {
    const links = rowsOf('a', 'b', 'c', 'd', 'e');
    const view = render(<Probe links={links} startIndex={0} endIndex={1} />);

    act(() => void jest.advanceTimersByTime(100));
    view.rerender(<Probe links={links} startIndex={2} endIndex={3} />);
    act(() => void jest.advanceTimersByTime(100));
    view.rerender(<Probe links={links} startIndex={3} endIndex={4} />);
    expect(reportDisplayedLinkPaths).not.toHaveBeenCalled();

    settle();
    expect(reportDisplayedLinkPaths).toHaveBeenCalledTimes(1);
    expect(reportDisplayedLinkPaths).toHaveBeenCalledWith(['d', 'e']);
  });

  // The virtualizer reports its own geometry, which can overhang the list on
  // either side. Neither end may produce an undefined row.
  it('clamps a window that overhangs the list', () => {
    render(<Probe links={rowsOf('a', 'b')} startIndex={-3} endIndex={9} />);
    settle();
    expect(reportDisplayedLinkPaths).toHaveBeenCalledWith(['a', 'b']);
  });

  // An empty report is the loop's "no links shown" contract — it PAUSES the
  // loop, which is different from never reporting at all.
  it('reports an empty window rather than staying silent', () => {
    render(<Probe links={[]} startIndex={0} endIndex={-1} />);
    settle();
    expect(reportDisplayedLinkPaths).toHaveBeenCalledWith([]);
  });
});

describe('useScrollTopOnQuery', () => {
  const scrollTo = jest.fn();
  const scroller = { scrollTo } as unknown as HTMLElement;

  function Probe() {
    useScrollTopOnQuery(() => scroller);
    return null;
  }

  beforeEach(() => scrollTo.mockClear());

  it('does not touch the scroller on the first render', () => {
    render(<Probe />);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(setScrolled).not.toHaveBeenCalled();
  });

  it('sends the pane back to the top when the view changes', () => {
    const view = render(<Probe />);

    mockQuery = {} as LinkQuery; // a new object — what a navigation produces
    act(() => view.rerender(<Probe />));

    expect(scrollTo).toHaveBeenCalledWith({ top: 0 });
    // Left true, an offset that no longer exists keeps `engaged` pinned and
    // stages every background sync behind the refresh pill.
    expect(setScrolled).toHaveBeenCalledWith(false);
  });

  it('stays put across a re-render that does not change the view', () => {
    const view = render(<Probe />);
    act(() => view.rerender(<Probe />));
    expect(scrollTo).not.toHaveBeenCalled();
  });
});

describe('useRemeasureHoldingAnchor', () => {
  // The virtualizer's arithmetic, without its DOM: every row starts measured at
  // `measured(row)`; `measure()` drops them all to `estimate`; `measureElement` on
  // a mounted row (a `[data-index]` under the scroller) measures it again.
  function fakeVirtualizer(rows: number, estimate: number, measured: (row: number) => number) {
    const fake = {
      count: rows,
      estimate,
      measured,
      sizes: Array.from({ length: rows }, (_, row) => measured(row)),
      scrollOffset: 0 as number | null,
      measurementsCache: [] as { index: number; start: number; size: number; end: number }[],
      getTotalSize() {
        let start = 0;
        fake.measurementsCache = fake.sizes.slice(0, fake.count).map((size, index) => {
          const item = { index, start, size, end: start + size };
          start += size;
          return item;
        });
        return start;
      },
      getVirtualItemForOffset(offset: number) {
        fake.getTotalSize();
        return [...fake.measurementsCache].reverse().find((item) => item.start <= offset);
      },
      measure() {
        fake.sizes = Array.from({ length: fake.count }, () => fake.estimate);
      },
      measureElement(el: Element) {
        const row = Number(el.getAttribute('data-index'));
        fake.sizes[row] = fake.measured(row);
      },
    };
    return fake;
  }

  // A scroller whose `scrollTop` clamps to `max`, as a browser's does to the
  // sized box it last laid out, with the rows MOUNTED under it.
  function fakeScroller(mounted: number[]) {
    const state = { top: 0, max: Infinity, mounted };
    const element = {
      get scrollTop() {
        return state.top;
      },
      set scrollTop(value: number) {
        state.top = Math.min(Math.max(0, value), state.max);
      },
      querySelectorAll: () =>
        state.mounted.map((row) => ({
          getAttribute: () => String(row),
        })),
    };
    return { state, element: element as unknown as HTMLElement };
  }

  const linksOf = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ path: `links/l${i}.enc` }));

  type Fake = ReturnType<typeof fakeVirtualizer>;
  function Probe(props: {
    fake: Fake;
    scroller: HTMLElement;
    resetKey: string;
    links: { path: string }[];
    columns?: number;
    onRelease?: (releaseHold: () => void) => void;
  }) {
    const columns = props.columns ?? 1;
    const releaseHold = useRemeasureHoldingAnchor({
      virtualizer: props.fake as unknown as Virtualizer<HTMLDivElement, Element>,
      getScrollElement: () => props.scroller,
      resetKey: props.resetKey,
      links: props.links,
      firstLinkOfRow: (row) => row * columns,
      rowOfLink: (link) => Math.floor(link / columns),
    });
    props.onRelease?.(releaseHold);
    return null;
  }

  // Row 50 at 5,000, scrolled 50 px into it. The rows start at their estimate
  // (100) because the hook re-measures on mount too, as the layouts always have:
  // a fixture whose estimate differed would move the geometry before the test did.
  function scrolledDown(fake: Fake, scroller: ReturnType<typeof fakeScroller>) {
    fake.scrollOffset = 5050;
    scroller.state.top = 5050;
  }

  it('leaves the scroll alone on the first render, with nothing yet on screen to hold', () => {
    const fake = fakeVirtualizer(100, 100, () => 100);
    const scroller = fakeScroller([48, 49, 50, 51]);
    scrolledDown(fake, scroller);
    render(<Probe fake={fake} scroller={scroller.element} resetKey="a" links={linksOf(100)} />);
    expect(scroller.state.top).toBe(5050);
  });

  it('keeps the first whole row where it was on screen when a reset re-estimates the rows above', () => {
    const fake = fakeVirtualizer(100, 100, () => 100);
    const scroller = fakeScroller([48, 49, 50, 51]);
    scrolledDown(fake, scroller);
    const links = linksOf(100);
    const view = render(
      <Probe fake={fake} scroller={scroller.element} resetKey="a" links={links} />,
    );

    // Title lines 3 → 1: the mounted rows measure 60, the rest fall to the new 80 estimate.
    fake.measured = () => 60;
    fake.estimate = 80;
    act(() =>
      view.rerender(<Probe fake={fake} scroller={scroller.element} resetKey="b" links={links} />),
    );

    // Held is row 51, the first wholly below the edge, 50 px under it. It now
    // starts at 48 × 80 + 3 × 60 = 4,020, so the scroll goes to 3,970. Unheld, it
    // stayed at 5,050 and the row jumped 1,080 px up.
    expect(scroller.state.top).toBe(3970);
    // Carried eagerly, so the next render's range is computed where the list now is.
    expect(fake.scrollOffset).toBe(3970);
  });

  it('follows the top link into its new row when the grid changes its column count', () => {
    // 600 links, 3 a row: the edge cuts row 100 (20,000), so held is row 101 —
    // links 303–305, at 20,200, 100 px below the edge.
    const fake = fakeVirtualizer(200, 200, () => 200);
    const scroller = fakeScroller([99, 100, 101]);
    fake.scrollOffset = 20100;
    scroller.state.top = 20100;
    const links = linksOf(600);
    const view = render(
      <Probe fake={fake} scroller={scroller.element} resetKey="3" links={links} columns={3} />,
    );

    // 2 a row: link 303 is now in row 151, at 30,200.
    fake.count = 300;
    act(() =>
      view.rerender(
        <Probe fake={fake} scroller={scroller.element} resetKey="2" links={links} columns={2} />,
      ),
    );
    expect(scroller.state.top).toBe(30100);
  });

  it('lands the target on the next commit when the first write was clamped', () => {
    const fake = fakeVirtualizer(100, 100, () => 100);
    const scroller = fakeScroller([48, 49, 50, 51]);
    scrolledDown(fake, scroller);
    const links = linksOf(100);
    const view = render(
      <Probe fake={fake} scroller={scroller.element} resetKey="a" links={links} />,
    );

    // Title lines 1 → 3: everything grows, and the reset's commit still drew the
    // sized box at the old total, so the browser clamps the first write.
    fake.measured = () => 140;
    fake.estimate = 120;
    scroller.state.max = 5500;
    act(() =>
      view.rerender(<Probe fake={fake} scroller={scroller.element} resetKey="b" links={links} />),
    );
    expect(scroller.state.top).toBe(5500);

    // The re-render `measure()` asks for draws the new total; the second hold lands.
    scroller.state.max = Infinity;
    act(() =>
      view.rerender(<Probe fake={fake} scroller={scroller.element} resetKey="b" links={links} />),
    );
    // Row 51 at 48 × 120 + 3 × 140 = 6,180, less the 50 px it sat below the edge.
    expect(scroller.state.top).toBe(6130);
  });

  // The card layout's return from the reader: the first measured width resets the
  // grid AND makes the restore ready, in one commit. The restore's `scrollToIndex`
  // runs in that commit's passive effect, before the commit `measure()` asks for —
  // where the second hold runs. Here the list is at the top, as a remounted pane
  // is, and the restore puts it at 3,000.
  function resetThenRestore(release: boolean) {
    const fake = fakeVirtualizer(100, 100, () => 100);
    const scroller = fakeScroller([0, 1, 2, 3]);
    const links = linksOf(100);
    let releaseHold: (() => void) | undefined;
    const onRelease = (fn: () => void) => (releaseHold = fn);
    const probe = (resetKey: string) => (
      <Probe
        fake={fake}
        scroller={scroller.element}
        resetKey={resetKey}
        links={links}
        onRelease={onRelease}
      />
    );
    const view = render(probe('a'));
    act(() => view.rerender(probe('b')));

    if (release) releaseHold?.();
    // `scrollToIndex` moves `scrollTop`; `scrollOffset` follows only on the scroll
    // event, which has not fired yet.
    scroller.state.top = 3000;
    act(() => view.rerender(probe('b')));
    return scroller.state.top;
  }

  it('writes the held row back over a scroll that lands between its two holds', () => {
    // The mechanism the release exists for: unreleased, the return lands at the top.
    expect(resetThenRestore(false)).toBe(0);
  });

  it('leaves a scroll the layout asked for alone once the hold is released', () => {
    expect(resetThenRestore(true)).toBe(3000);
  });

  it('holds nothing when the top link has left the list', () => {
    const fake = fakeVirtualizer(100, 100, () => 100);
    const scroller = fakeScroller([48, 49, 50, 51]);
    scrolledDown(fake, scroller);
    const links = linksOf(100);
    const view = render(
      <Probe fake={fake} scroller={scroller.element} resetKey="a" links={links} />,
    );

    fake.measured = () => 60;
    fake.estimate = 80;
    const without = links.filter((link) => link.path !== 'links/l51.enc');
    act(() =>
      view.rerender(<Probe fake={fake} scroller={scroller.element} resetKey="b" links={without} />),
    );
    expect(scroller.state.top).toBe(5050);
  });
});

describe('useRestoreReturnRow', () => {
  const scrollToLink = jest.fn();
  const showMore = jest.fn();
  const scroller = document.createElement('div');

  const linkRows = (...ids: string[]) => rowsOf(...ids.map((id) => `links/${id}.enc`));

  type Props = {
    links?: LinkView[];
    isLoading?: boolean;
    hasMore?: boolean;
    ready?: boolean;
  };

  function Probe({ links = [], isLoading = false, hasMore = false, ready = true }: Props) {
    useRestoreReturnRow({
      links,
      isLoading,
      hasMore,
      showMore,
      ready,
      getScrollElement: () => scroller,
      scrollToLink,
    });
    return null;
  }

  beforeEach(() => {
    sessionStorage.clear();
    scrollToLink.mockClear();
    showMore.mockClear();
    mockSearch = '';
  });

  it('does nothing when no row was recorded', () => {
    render(<Probe links={linkRows('a', 'b')} hasMore />);

    expect(scrollToLink).not.toHaveBeenCalled();
    expect(showMore).not.toHaveBeenCalled();
  });

  it('scrolls to the recorded link once it is loaded, then forgets it', () => {
    recordReturnRow('b');
    const view = render(<Probe links={linkRows('a', 'b', 'c')} />);

    expect(scrollToLink).toHaveBeenCalledTimes(1);
    expect(scrollToLink).toHaveBeenCalledWith(1);

    // A later render — a sync landing a row — must not move the pane again.
    act(() => view.rerender(<Probe links={linkRows('z', 'a', 'b', 'c')} />));
    expect(scrollToLink).toHaveBeenCalledTimes(1);

    // …and the record is gone: the next mount of the links page restores nothing.
    scrollToLink.mockClear();
    render(<Probe links={linkRows('a', 'b')} />);
    expect(scrollToLink).not.toHaveBeenCalled();
  });

  it('waits for the first page rather than concluding the link is gone', () => {
    recordReturnRow('b');
    const view = render(<Probe isLoading />);
    expect(showMore).not.toHaveBeenCalled();

    act(() => view.rerender(<Probe links={linkRows('a', 'b')} />));
    expect(scrollToLink).toHaveBeenCalledWith(1);
  });

  it('pages in more rows while the link is not loaded, once per page', () => {
    recordReturnRow('deep');
    const view = render(<Probe links={linkRows('a', 'b')} hasMore />);
    expect(showMore).toHaveBeenCalledTimes(1);

    // A re-render at the same length is not a new page.
    act(() => view.rerender(<Probe links={linkRows('a', 'b')} hasMore />));
    expect(showMore).toHaveBeenCalledTimes(1);

    act(() => view.rerender(<Probe links={linkRows('a', 'b', 'c')} hasMore />));
    expect(showMore).toHaveBeenCalledTimes(2);

    act(() => view.rerender(<Probe links={linkRows('a', 'b', 'c', 'deep')} hasMore />));
    expect(scrollToLink).toHaveBeenCalledWith(3);
  });

  it('gives up when the view runs out of pages', () => {
    recordReturnRow('trashed');
    const view = render(<Probe links={linkRows('a', 'b')} hasMore />);
    act(() => view.rerender(<Probe links={linkRows('a', 'b', 'c')} hasMore={false} />));

    expect(scrollToLink).not.toHaveBeenCalled();

    // Gone for good: the next mount does not go looking again.
    showMore.mockClear();
    render(<Probe links={linkRows('a')} hasMore />);
    expect(showMore).not.toHaveBeenCalled();
  });

  it('stops paging at the cap rather than reading a whole library for a lost link', () => {
    recordReturnRow('trashed');
    const many = linkRows(...Array.from({ length: 1000 }, (_, i) => `l${i}`));
    render(<Probe links={many} hasMore />);

    expect(showMore).not.toHaveBeenCalled();
    expect(scrollToLink).not.toHaveBeenCalled();
  });

  it('does not place the row before the layout can', () => {
    recordReturnRow('b');
    const view = render(<Probe links={linkRows('a', 'b')} ready={false} />);
    expect(scrollToLink).not.toHaveBeenCalled();

    act(() => view.rerender(<Probe links={linkRows('a', 'b')} ready />));
    expect(scrollToLink).toHaveBeenCalledWith(1);
  });

  it('restores only in the view the reader was opened from', () => {
    mockSearch = 'list=list-abc';
    recordReturnRow('b'); // recorded against the bare view: nothing recorded a list view
    render(<Probe links={linkRows('a', 'b')} hasMore />);

    expect(scrollToLink).not.toHaveBeenCalled();
    expect(showMore).not.toHaveBeenCalled();

    // …and the record is left for the view it belongs to.
    mockSearch = '';
    render(<Probe links={linkRows('a', 'b')} />);
    expect(scrollToLink).toHaveBeenCalledWith(1);
  });

  it.each(['wheel', 'touchstart', 'keydown', 'pointerdown'])(
    'stands down when the user takes the scroll (%s)',
    (type) => {
      recordReturnRow('deep');
      const view = render(<Probe links={linkRows('a', 'b')} hasMore />);

      act(() => {
        scroller.dispatchEvent(new Event(type));
      });
      act(() => view.rerender(<Probe links={linkRows('a', 'b', 'deep')} hasMore />));

      expect(scrollToLink).not.toHaveBeenCalled();
    },
  );
});
