import { TABLE_COLUMN_IDS, type TableColumnId } from '@stxapps/shared';

import {
  ADDRESS_MODE_COPY,
  CARD_IMAGE_COPY,
  keptCopyBadgeLabel,
  LINK_FIELD_COPY,
  SORT_ON_OPTION_COPY,
  TABLE_COLUMN_COPY,
} from './appearance-copy';

// ONE FIELD, ONE NAME WHEREVER IT IS CHOSEN (the TABLE_COLUMN_COPY header). The
// same piece of a link is picked in four places — the list/card options
// (LINK_FIELD_COPY), the Address choice (ADDRESS_MODE_COPY), Sort by
// (SORT_ON_OPTION_COPY) and the table's column chooser (TABLE_COLUMN_COPY.label) —
// and each map is its own literal, so nothing but this spec notices one of them
// renamed alone. That is how the chooser said "URL" and "Copy" while the options
// beside it said "Full URL" and "Kept-copy icon": two names for one column, one
// screen apart. Only the table HEADER may abbreviate, and it is not checked here.
//
// The table's column ids that are some other picker's field, with that picker's
// word. Every id is in this map or in OWN_NAME below, so a new column has to be
// placed in one of them before this spec passes.
const SAME_FIELD: Partial<Record<TableColumnId, string>> = {
  host: ADDRESS_MODE_COPY.host,
  url: ADDRESS_MODE_COPY.url,
  listName: LINK_FIELD_COPY.listName,
  tags: LINK_FIELD_COPY.tags,
  createdAt: SORT_ON_OPTION_COPY.createdAt.label,
  updatedAt: SORT_ON_OPTION_COPY.updatedAt.label,
  note: LINK_FIELD_COPY.note,
  keptCopy: LINK_FIELD_COPY.keptCopy,
};
// Columns no other picker names (none today).
const OWN_NAME: readonly TableColumnId[] = [];

describe('the names a field is chosen by', () => {
  it.each(TABLE_COLUMN_IDS.map((id) => [id]))(
    'the column chooser names %s as every other picker does',
    (id) => {
      if (OWN_NAME.includes(id)) return;
      expect(SAME_FIELD).toHaveProperty(id);
      expect(TABLE_COLUMN_COPY[id].label).toBe(SAME_FIELD[id]);
    },
  );

  it("gives the card's image and the list's one name, the link's preview image", () => {
    // One stored field (`image`) behind the card's Off/Short/Medium/Tall select
    // and the list's switch; "Thumbnail" on one and "Image" on the other read as
    // two settings.
    expect(CARD_IMAGE_COPY.label).toBe(LINK_FIELD_COPY.image);
  });
});

describe('keptCopyBadgeLabel', () => {
  // The badge shows for a read-mode copy, a screenshot, or both, and its spoken
  // name says which — a screenshot-only link announced as having a read-mode copy
  // promises a reader view that Read won't open.
  it.each([
    [true, false, /read-mode copy/, /screenshot/],
    [false, true, /screenshot/, /read-mode/],
  ])('readMode=%s screenshot=%s names only what the link has', (readMode, screenshot, has, not) => {
    const label = keptCopyBadgeLabel(readMode, screenshot);
    expect(label).toMatch(has);
    expect(label).not.toMatch(not);
  });

  it('names both when the link has both', () => {
    const label = keptCopyBadgeLabel(true, true);
    expect(label).toMatch(/read-mode copy/);
    expect(label).toMatch(/screenshot/);
  });
});
