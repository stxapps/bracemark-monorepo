import type {
  AddressMode,
  CardImageHeight,
  CardSize,
  DateMode,
  LinkFieldId,
  LinksLayout,
  LinkSortOn,
  LinkSortOrder,
  TableColumnId,
  ThemeMode,
} from '@stxapps/shared';

// The label and hint on every radio row in Settings → Appearance — theme, link
// layout and its display options, and link sort. Rendered on TWO surfaces each
// (web's `_appearance/` section and its native port, plus the View options
// popover/sheet), which are separate components that had every one of these strings
// written out twice.
//
// Only the WORDS are here. The ICON is not: web hands its option records a
// rendered `<Sun className="size-4" />` and native hands them the `LucideIcon`
// component itself, so the icon is genuinely a different value on each platform
// and stays at the call site. Each section keeps its own record and spreads these
// into it.
//
// Keyed by the same union the setting is stored as, so a new member of
// `THEME_MODES` (or the others) fails to typecheck here until it has words —
// which is the point of the `Record` rather than a loose object.

type OptionCopy = { label: string; hint: string };

export const LAYOUT_OPTION_COPY: Record<LinksLayout, OptionCopy> = {
  list: { label: 'List', hint: 'A dense, single-column list.' },
  card: { label: 'Card', hint: 'A grid of preview cards.' },
  table: { label: 'Table', hint: 'Rows with the columns you choose, on a wide screen.' },
};

export const SORT_ON_OPTION_COPY: Record<LinkSortOn, OptionCopy> = {
  updatedAt: { label: 'Date modified', hint: 'Order by when a link was last changed.' },
  createdAt: { label: 'Date added', hint: 'Order by when a link was saved.' },
};

export const SORT_ORDER_OPTION_COPY: Record<LinkSortOrder, OptionCopy> = {
  desc: { label: 'Newest first', hint: 'The most recent links at the top.' },
  asc: { label: 'Oldest first', hint: 'The oldest links at the top.' },
};

export const THEME_MODE_OPTION_COPY: Record<ThemeMode, OptionCopy> = {
  light: { label: 'Light', hint: 'Always use the light theme.' },
  dark: { label: 'Dark', hint: 'Always use the dark theme.' },
  system: { label: 'System', hint: 'Follow your device’s appearance.' },
  custom: { label: 'Custom time', hint: 'Light by day, dark by night — you set the times.' },
};

// The display options (docs/link-layouts.md). Short labels: these sit in compact
// rows under the layout radios, not in hinted option cards — so the hint is NOT on
// screen, and the label has to carry the meaning alone. "Max": the lines are a CAP,
// not a reservation (a short title still takes one line at 3), and "Title lines: 3"
// read as "every title takes 3".
export const TITLE_LINES_COPY = {
  label: 'Max title lines',
  hint: 'The most lines a title can use.',
};
export const TAG_LINES_COPY = {
  label: 'Max tag lines',
  hint: 'The most lines tags can use. The rest go behind “+N”.',
};
export const CARD_SIZE_COPY = { label: 'Card size' };
// The card's banner and the list's small image are ONE field (`image`) — the link's
// preview image, its fetched one or the one the user set — so they carry one name,
// "Preview image", the help pages' and Settings → Link previews' word. Never
// "Thumbnail" (only the list's size of it) or a bare "Image" (a card has several:
// the favicon, a read-mode copy's).
export const CARD_IMAGE_COPY = { label: 'Preview image' };

export const CARD_SIZE_OPTION_COPY: Record<CardSize, string> = {
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
};

// The card's image: off, or one of the heights.
export const CARD_IMAGE_OPTION_COPY: Record<CardImageHeight | 'off', string> = {
  off: 'Off',
  short: 'Short',
  medium: 'Medium',
  tall: 'Tall',
};

export const LINK_FIELD_COPY: Record<LinkFieldId, string> = {
  image: 'Preview image', // the list's switch; see CARD_IMAGE_COPY
  address: 'Address',
  listName: 'List name',
  tags: 'Tags',
  date: 'Date',
  note: 'Note icon',
  // The `keptCopy` badge: this link has something under its menu's Read — a
  // read-mode copy or a screenshot (Read opens either). Named for that action,
  // which it predicts exactly: Read is in the menu when, and only when, the badge
  // shows. That also covers the screenshot-only link, which "Read-mode copy icon"
  // got wrong. Bracemark has no read/unread state for "Read" to be mistaken for;
  // the open book glyph, the exact spoken name (keptCopyBadgeLabel, below) and
  // web's hover title carry the rest. Never "Kept-copy icon" — "kept copies" is
  // the code's word, not a label (docs/brand-assets.md, _terminology_) — and never
  // "Page copy", one planned kind that ships later.
  keptCopy: 'Read icon',
};

// The badge's accessible name, exact where the label can't be (the label is short
// for the room; a spoken name has none to save): what this link actually has.
export function keptCopyBadgeLabel(readMode: boolean, screenshot: boolean): string {
  if (readMode && screenshot) return 'Has a read-mode copy and a screenshot';
  return readMode ? 'Has a read-mode copy' : 'Has a screenshot';
}

export const ADDRESS_MODE_COPY: Record<AddressMode, string> = {
  host: 'Site',
  url: 'Full URL',
  none: 'None',
};

// `sorted` shows whichever date the list is sorted by (layout-options.ts,
// DATE_MODES). "Same as sort", not "Sort date" (read as jargon) or "Date sorted
// by" (read as the date a link was sorted, and as "Date · Date sorted by" in the
// row): it says what the choice does, beside the dates it stands in for.
export const DATE_MODE_COPY: Record<DateMode, string> = {
  sorted: 'Same as sort',
  createdAt: 'Date added',
  updatedAt: 'Date modified',
  none: 'None',
};

// The table's column names (web only — the table is), in TWO lengths, because they
// are read in two places of very different width:
//   - `header`, over the column, where the narrowest are 56px (Note, Read), so it
//     takes the short word;
//   - `label`, in the column chooser, which has the room to name the field the way
//     every other place a user picks it does — the list/card options'
//     (LINK_FIELD_COPY: "List name", "Note icon", "Read icon"), the Address
//     choice's ("Full URL"), Sort by's ("Date added"). One field, one name wherever
//     it is chosen; only the header abbreviates, and "Date added" over "Added"
//     still reads as one column. (The Read column was headed "Copy" until it
//     took the Read action's name: "Copy" read as the verb, beside "Copy link".)
// One record of pairs, not two maps, so a new column can't get one without the
// other. The title column has no entry: it is always there (the chooser's fixed
// first row, and the header's own "Title").
export const TABLE_COLUMN_COPY: Record<TableColumnId, { header: string; label: string }> = {
  host: { header: 'Site', label: 'Site' },
  url: { header: 'URL', label: 'Full URL' },
  listName: { header: 'List', label: 'List name' },
  tags: { header: 'Tags', label: 'Tags' },
  createdAt: { header: 'Added', label: 'Date added' },
  updatedAt: { header: 'Modified', label: 'Date modified' },
  note: { header: 'Note', label: 'Note icon' },
  keptCopy: { header: 'Read', label: 'Read icon' },
};
