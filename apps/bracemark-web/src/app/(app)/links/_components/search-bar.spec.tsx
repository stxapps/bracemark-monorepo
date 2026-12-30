/**
 * @jest-environment jsdom
 */
// The basic box is a draft beside the committed query, and it has two ways to be wrong that
// look the same on screen: not following a search committed elsewhere, and throwing away
// typing when nothing was committed. An app relock is the second one's trigger: it runs
// every effect again on unlock (docs/locks.md, _a relock hides, and gives back_).
import { Activity } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';

import { emptyQuery, type LinkQuery } from '@stxapps/web-react';

import { SearchBar } from './search-bar';

let mockQuery: LinkQuery;

jest.mock('../_contexts/page-provider', () => ({
  useLinksPage: () => ({ query: mockQuery, setQuery: jest.fn() }),
}));
jest.mock('../_contexts/view-state-provider', () => ({
  useLinksViewState: () => ({ restorePreSearch: jest.fn() }),
}));
jest.mock('@/contexts/paywall-provider', () => ({
  usePaywall: () => ({ openPaywall: jest.fn() }),
}));
jest.mock('@stxapps/web-react', () => ({
  emptyQuery: () => ({
    text: { all: [], any: [], none: [] },
    url: { all: [], any: [], none: [] },
    title: { all: [], any: [], none: [] },
    note: { all: [], any: [], none: [] },
    lists: { any: [], none: [] },
    tags: { all: [], any: [], none: [] },
  }),
  useEntitlements: () => ({ entitlements: {} }),
  useLists: () => [],
  useTags: () => [],
}));

const searching = (...words: string[]): LinkQuery => {
  const query = emptyQuery();
  query.text.all = words;
  return query;
};
const box = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Search links' });
const tree = (mode: 'visible' | 'hidden' = 'visible') => (
  <Activity mode={mode}>
    <SearchBar />
  </Activity>
);

beforeEach(() => {
  mockQuery = searching();
});

it('follows the committed search, in and out', () => {
  const view = render(tree());
  mockQuery = searching('sour', 'dough');
  view.rerender(tree());
  expect(box().value).toBe('sour dough');

  mockQuery = searching();
  view.rerender(tree());
  expect(box().value).toBe('');
});

it('keeps a half-typed search over a relock', async () => {
  const view = render(tree());
  fireEvent.change(box(), { target: { value: 'sour' } });

  await act(async () => view.rerender(tree('hidden')));
  await act(async () => view.rerender(tree('visible')));
  expect(box().value).toBe('sour');
});
