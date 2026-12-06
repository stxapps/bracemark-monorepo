import type { Extraction } from './entities';
import type { LinkItem } from './items';
import {
  hasTextClause,
  linkFieldsMatch,
  needsExtractionJoin,
  textMatches,
  titleMatches,
} from './link-match';
import { type Clause, emptyQuery, type LinkQuery } from './link-query';

const TEXT_FIELDS = ['url', 'title', 'text', 'note'] as const;
type TextField = (typeof TEXT_FIELDS)[number];

const clause = (c: Partial<Clause>): Clause => ({ any: [], all: [], none: [], ...c });
const query = (field: TextField, c: Partial<Clause>): LinkQuery => ({
  ...emptyQuery(),
  [field]: clause(c),
});

const link = (extra: Partial<LinkItem> = {}): LinkItem => ({
  path: 'links/a.enc',
  url: 'https://Example.com/recipes',
  listId: 'my-list',
  tagIds: [],
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

const extraction = (title: string): Extraction => ({
  id: 'a',
  title,
  facets: {},
  createdAt: 1,
  updatedAt: 1,
});

describe('which path a query takes', () => {
  // false sends the read layers down the index-only browse path, which runs no
  // text filter at all: a text field missing here would match every link.
  it.each(TEXT_FIELDS)('counts a %s clause as a text clause', (field) => {
    expect(hasTextClause(query(field, { any: ['x'] }))).toBe(true);
  });

  it('counts nothing on a plain browse query', () => {
    expect(hasTextClause(emptyQuery())).toBe(false);
  });

  // Exactly the fields that read the title need the extraction join. A title
  // reader left out runs without the extraction and filters on a missing title;
  // a link-blob field put in pays a decode per link for nothing.
  it.each([
    ['title', true],
    ['text', true],
    ['url', false],
    ['note', false],
  ] as const)('needs the extraction join for %s: %s', (field, needs) => {
    expect(needsExtractionJoin(query(field, { any: ['x'] }))).toBe(needs);
  });
});

describe('what a text clause matches', () => {
  // A search runs over the title on screen. The extracted title a user's own
  // title replaced is invisible, so a hit on it would be a row with no reason
  // for being there.
  it("searches the user's title, not the extracted one it overrides", () => {
    const row = link({ customTitle: 'Mine' });
    const found = extraction('Extracted');
    expect(titleMatches(row, found, query('title', { any: ['mine'] }))).toBe(true);
    expect(titleMatches(row, found, query('title', { any: ['extracted'] }))).toBe(false);
    expect(textMatches(row, found, query('text', { any: ['extracted'] }))).toBe(false);
  });

  it('falls back to the extracted title without an override', () => {
    expect(titleMatches(link(), extraction('Pasta'), query('title', { any: ['pasta'] }))).toBe(
      true,
    );
  });

  // Basic search is url ⊕ title: one word may land in each half.
  it('matches a basic search across the url and the title together', () => {
    const q = query('text', { all: ['example', 'pasta'] });
    expect(textMatches(link(), extraction('Pasta'), q)).toBe(true);
    expect(textMatches(link(), undefined, q)).toBe(false);
  });

  it('matches regardless of case in the link', () => {
    expect(linkFieldsMatch(link(), query('url', { any: ['example'] }))).toBe(true);
  });

  // An absent field is an empty haystack: nothing to find, nothing to exclude.
  it.each([
    ['note', (q: LinkQuery) => linkFieldsMatch(link(), q)],
    ['title', (q: LinkQuery) => titleMatches(link(), undefined, q)],
  ] as const)('treats an absent %s as empty', (field, matches) => {
    expect(matches(query(field, { any: ['x'] }))).toBe(false);
    expect(matches(query(field, { all: ['x'] }))).toBe(false);
    expect(matches(query(field, { none: ['x'] }))).toBe(true);
  });

  it('applies the note clause beside the url clause', () => {
    const q = { ...query('url', { any: ['example'] }), note: clause({ any: ['dinner'] }) };
    expect(linkFieldsMatch(link({ note: 'For dinner' }), q)).toBe(true);
    expect(linkFieldsMatch(link({ note: 'For lunch' }), q)).toBe(false);
  });
});
