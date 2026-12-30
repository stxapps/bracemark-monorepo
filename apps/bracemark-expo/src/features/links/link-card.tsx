// Grid card item for `linksLayout: 'card'` — the expo port of bracemark-web's card
// (`_layouts/card-layout.tsx` is the canonical doc for the card anatomy).
// FlashList's `numColumns` replaces web's virtualize-by-rows-of-N chunking
// (see main.tsx), so this file is only the card itself.
//
// INTRINSIC height, web's rationale: a card fits its content — one title line or
// two, chips or none — and the row it sits in is as tall as its tallest card.
// FlashList's GridLayoutManager gives every cell in a row the tallest cell's
// height as a `minHeight`, and the `grow` on the WRAPPER fills it. The card
// inside does NOT grow (web's `items-start`, same change): its border hugs its
// own content, so a short card beside a tall one no longer draws a box around the
// difference — up to a title's second line plus a chip strip of nothing. That
// slack now falls outside the card as gutter, which costs the row's bottom edges
// their alignment; web took the same trade, on the grounds that an enclosed void
// reads as a rendering fault where a ragged edge reads as content-fit.
//
// This replaces a fixed budget — a dp constant plus a font-scaled text part,
// since the OS font scale multiplies fontSize alone. That split existed because
// this was the one layout in the app where accessibility text scaling actually
// CLIPPED (the card is `overflow-hidden`); with the height measured, the card
// simply grows and the whole apparatus (the budget, the split, useCappedFontScale
// here) is gone. What's left as a number is the banner, and it isn't a budget:
// it's the card's own width times a ratio.
import { memo } from 'react';
import { Pressable, View } from 'react-native';

import { cachedHostFromText } from '@stxapps/expo-react';
import { CARD_IMAGE_ASPECTS, CARD_SIZE_WIDTHS, displayUrl } from '@stxapps/shared';

import { Checkbox } from '../../components/ui/checkbox';
import { Text } from '../../components/ui/text';
import { openLink } from '../../lib/open-url';
import { Favicon, LinkPreviewImage } from './link-media';
import { LinkRowMenu } from './link-row-menu';
import { LinkTagChips } from './link-tag-chips';
import { RelativeTime } from './relative-time';
import {
  addressText,
  itemDate,
  KeptCopyBadge,
  type LinkItemProps,
  listNameFor,
  ListNameText,
  MetaDot,
  NoteBadge,
  PinnedBadge,
} from './shared';
import { useLinksViewActions } from './view-state-provider';

// The banner is 12:7 — its height is 58.33% of the card's width — so it scales
// with the column count instead of being pinned to one number (web's
// `aspect-[12/7]`). Spelled as a HEIGHT computed off the item width main.tsx
// hands down rather than as an aspect class: a plain dp height needs nothing
// from the class layer to be exactly right on the first frame — which is what
// keeps the cell from measuring twice as the image resolves.
// The ratio itself is the `imageHeight` option's (CARD_IMAGE_ASPECTS in
// @stxapps/shared — 12:7 is `tall`, the default), and with the image off there is
// no banner at all.
// The cell's horizontal chrome — the wrapper's p-2, both sides — so the CARD is
// the item width less this. main.tsx's column math imports it rather than
// spelling 16 again: that gutter is exactly what separates a cell's width from
// the card a reader sees, and the card size's minimum is a promise about the latter.
export const CARD_H_CHROME = 16;
// The other end of the range, and the same cap web sets (the card size's `max`,
// CARD_SIZE_WIDTHS in @stxapps/shared — 420 for medium): a cell keeps growing until
// one more column fits, so uncapped its card would run up to ~495 wide at one medium
// column and ~457 at two. That card is mostly banner, over a title stranded on one long
// line; the cap keeps a card a card, and the cell's leftover width becomes
// margin either side of it (`self-center`). No phone reaches it — a 430pt device
// gives a 398 card — it's for the widths a tablet or a foldable opens up.
// The strip's inset (px-3) and the card's 1pt border, both sides — what the tag
// strip's width is short of the card's, for its first-render seed
// (link-tag-chips.tsx, _the width at first render_).
const STRIP_CHROME = 24 + 2;

export const LinkCard = memo(function LinkCard({
  link,
  pinned,
  pinnedAbove,
  pinnedBelow,
  tagsById,
  itemWidth,
  selectMode,
  selected,
  onToggle,
  sortOn,
  options: { card: options },
  listNames,
  viewedListId,
}: LinkItemProps) {
  const { enterBulkEdit } = useLinksViewActions();
  // This layout's display options (docs/link-layouts.md) — web's card reads the
  // same ones, the same way.
  const { fields } = options;
  const maxCardWidth = CARD_SIZE_WIDTHS[options.size].max;
  const cardWidth = Math.min(itemWidth - CARD_H_CHROME, maxCardWidth);
  const previewHeight = Math.round(cardWidth * CARD_IMAGE_ASPECTS[options.imageHeight]);
  const address = addressText(link, fields.address);
  const listName = listNameFor(link, fields.listName, listNames, viewedListId);
  const showNote = fields.note && link.note !== undefined && link.note !== '';
  const showKept = fields.keptCopy && !!(link.readModeId || link.screenshotId);
  const date = itemDate(link, fields.date, sortOn);

  return (
    // p-2 is half the 16pt grid gutter: with the pane's matching content padding
    // (main.tsx CARD_GRID_PADDING), edges and inter-card gaps both come to 16 —
    // web's p-4 container + gap-4 grid. `grow`, not `flex-1`: flexGrow alone
    // leaves the cell's base size its CONTENT, which is what FlashList measures
    // on the first pass; `flex-1`'s flexBasis 0 would measure as an empty cell.
    <View className="grow p-2">
      {/* Two meanings, two roles, and long-press as the way into bulk-edit —
          see the twin comment in link-row.tsx for all three. */}
      <Pressable
        role={selectMode ? 'checkbox' : 'link'}
        aria-checked={selectMode ? selected : undefined}
        onPress={() => (selectMode ? onToggle(link) : openLink(link.url))}
        // Set even while selecting — link-row.tsx's TRAP: without it the
        // release that ends the entering long-press unpicks the card.
        onLongPress={() => {
          enterBulkEdit();
          onToggle(link);
        }}
        // No `grow`: the wrapper above fills the cell, this hugs its content.
        // `w-full max-w-105 self-center` is web's `mx-auto w-full max-w-105` —
        // the card takes the cell up to MAX_CARD_WIDTH, then centres in it.
        // The selected card takes the accent on its EXISTING 1pt border, where
        // web draws `ring-1 ring-muted-foreground` outside its own — the same
        // weight, and the different mechanism is forced rather than chosen. A
        // ring is a box-shadow, which web adds without touching layout, while a
        // second point of border here would reflow the card; and Uniwind does
        // not close the gap, it only looks like it does. It "maps" `ring-1` —
        // into a `--tw-ring-shadow` assembled from `--tw-ring-inset` /
        // `--tw-ring-offset-width` / `--tw-ring-color`, none of which exist on
        // this side — so the box-shadow lands as a garbage string rather than as
        // an error. Exactly the silent-failure shape theme.md warns about, and
        // the reason this stays a border colour.
        //
        // `bg-muted` alone was the whole selected state and it barely reads on
        // this layout — the banner is 0.583 of the card's width in height, so
        // the fill only shows in the text strip under it, under half the card
        // and as little as a third of it. The 1pt accent is what makes a
        // multi-select legible at grid distance. The one thing web's ring buys
        // that this can't: a box-shadow paints OUTSIDE the card, always against
        // the page background, where this border runs along the card's own edge
        // and so composites with the banner photo for the top half of its
        // travel.
        // The cap is the card size's `max`, as a style: a class can't be built
        // from a number at runtime.
        style={{ maxWidth: maxCardWidth }}
        className={`w-full self-center overflow-hidden rounded-lg border ${
          selected ? 'border-muted-foreground bg-muted' : 'border-border active:bg-muted/50'
        }`}
      >
        {/* The banner: the preview image once its bytes are resident (fetched
            on demand by mounting — link-media.tsx), else the full-bleed hue
            panel. The height is the slot's, so both fallbacks fill it. */}
        {fields.image && (
          <View style={{ height: previewHeight }}>
            <LinkPreviewImage link={link} className="h-full w-full" fallback="panel" />
          </View>
        )}
        {/* The selection checkbox floats over the banner's top-leading corner,
            web's card verbatim (`_layouts/shared/link-row-widgets.tsx` carries
            why a card can't use the meta line's slot for it). Absolute against
            the card, since every RN view is `position: relative` already, and
            declared AFTER the banner so paint order alone lifts it — no zIndex
            needed, and none asked for.

            The wrapper shrink-wraps the control rather than boxing it at a
            fixed size-8: the checkbox already carries `hitSlop={24}`
            (ui/checkbox.tsx), so the target is generous whatever the visible box
            says. It is opaque `bg-background` at the checkbox's own radius
            because an unchecked checkbox is a 1pt `border-input` outline over a
            transparent middle, which disappears against a light photo; checked,
            `bg-primary` covers it. Neither that radius nor the control's size
            is spelled as a NUMBER in this comment — each is stated once, in the
            class below — because a number restated in prose is exactly how this
            plate came to claim 4pt while the kit had moved to 6
            (docs/theme.md, _the two kits_). Opacity would have done as well
            here, but `bg-background/80` is what web pairs with
            `backdrop-blur-sm`, and blur has no RN equivalent — a translucent
            plate with nothing behind it is just a weaker plate. */}
        {selectMode && (
          <View className="absolute top-2 left-2 rounded-[6px] bg-background">
            {/* size-6, where the list row keeps the component's size-4: a corner
                floating over a photograph has nothing beside it to set its scale
                (web's card, same call — and there it also stops a `rounded-[6px]`
                16px box reading as a disc once it fills). `cn` is tailwind-merge,
                so this replaces the component's size rather than racing it. The
                12pt check inside is untouched — 12 of 24 is the proportion web
                lands at with its 14 of 24. */}
            <Checkbox
              aria-label={`Select ${link.title || displayUrl(link.url)}`}
              checked={selected}
              onCheckedChange={() => onToggle(link)}
              className="size-6"
            />
          </View>
        )}
        <View className="gap-2 p-3">
          {/* The meta line: host, then the badges, then the ⋯ menu at the
              trailing edge (web's card, verbatim). The badges ride this line in
              all four layouts — web's list-layout.tsx carries the argument: the
              host is bounded where the title is not, so this is the line with
              slack, and they sit NEXT TO the host rather than out at the
              trailing edge — `shrink` on the host below, where this used to
              carry `flex-1` (link-row.tsx has the full note: `flex-1` made the
              host claim the line whatever it held, and RN children don't shrink
              by default, so the class is doing what web's bare `truncate` gets
              for free). The ⋯ menu keeps the trailing edge on an `ml-auto`
              wrapper, web's own `ml-auto` on the same slot — with a host that no
              longer grows, nothing else would hold it there. The menu sits on
              this line rather than floating over the banner, so nothing covers
              the preview. It can sit INSIDE the card's
              Pressable on this platform (RN's responder hands the touch to the
              innermost pressable), which is the whole trick web has to buy with
              a stretched overlay. */}
          <View className="flex-row items-center gap-1.5">
            {/* text-base, the size the title below reads at — the pairing the
                list row makes at its own denser text-sm (link-row.tsx), and web's
                card verbatim. The host is the second thing read, not a caption;
                it stays subordinate on colour, not on size. Costs the line
                nothing: the ⋯ / checkbox slot is size-8 and a 16pt line box is
                24. The size-4 favicon lands at the list row's proportion too —
                the mark matches the font size there (14/14) as here (16/16). */}
            {address && (
              <View className="shrink flex-row items-center gap-1.5">
                <Favicon
                  host={cachedHostFromText(link.url)}
                  className="size-4 shrink-0 rounded-sm"
                />
                <Text numberOfLines={1} className="shrink text-base text-muted-foreground">
                  {address}
                </Text>
              </View>
            )}
            {pinned && <PinnedBadge />}
            {showNote && <NoteBadge />}
            {showKept && <KeptCopyBadge link={link} />}
            {selectMode ? (
              // A SPACER holding the ⋯ menu's footprint (size-8) while the
              // checkbox is up in the banner's corner — web's card, verbatim.
              // The menu itself can't stay: an action this mode doesn't offer
              // shouldn't be painted, and leaving it pressable-but-dead would
              // take the touch that should be selecting the card. Nor can the
              // slot simply go: this line's HEIGHT is that size-8 box, so the
              // meta line — and with it the whole card — would shrink by 8pt
              // the moment the mode turned on, re-measuring every cell in the
              // grid. (It used to carry the badges' position too, back when the
              // host was `flex-1`; they hold their place beside the host now,
              // so height is the whole of it.) Reserved and empty, nothing on
              // the line moves when the mode turns on, and a plain View claims
              // no responder — so a touch here reaches the card's Pressable and
              // selects, like any other empty part of the card.
              <View aria-hidden className="ml-auto size-8 shrink-0" />
            ) : (
              <View className="ml-auto">
                <LinkRowMenu
                  link={link}
                  pinned={pinned}
                  pinnedAbove={pinnedAbove}
                  pinnedBelow={pinnedBelow}
                />
              </View>
            )}
          </View>
          {/* text-base, not the list row's text-sm: a card is the layout with the
              most room per link, so its title reads at body size (web's card,
              verbatim). Two lines, and they cost nothing on the cards that use
              one — the card is intrinsic-height now. */}
          <Text numberOfLines={options.titleLines} className="text-base font-medium">
            {link.title || displayUrl(link.url)}
          </Text>
          {/* The info line — web's card says why: the list name and the date on ONE
              text-sm line under the title, a dot between them when both show. The
              list name gives way (`shrink`, since Yoga children don't by default);
              the date never does. The address line above has no dot: a card is
              about a narrow row's width, and a narrow row's line has none. */}
          {(listName || date) && (
            <View className="flex-row items-center gap-2">
              {listName && (
                <View className="shrink">
                  <ListNameText name={listName} className="text-sm" ownLine />
                </View>
              )}
              {listName && date && <MetaDot className="text-sm" />}
              {date && (
                <RelativeTime
                  epochMs={date.epochMs}
                  verb={date.verb}
                  className="shrink-0 text-sm"
                />
              )}
            </View>
          )}
        </View>
        {fields.tags && (
          <LinkTagChips
            link={link}
            tagsById={tagsById}
            selectMode={selectMode}
            maxLines={options.tagLines}
            seedWidth={cardWidth - STRIP_CHROME}
            className="px-3 pb-3"
          />
        )}
      </Pressable>
    </View>
  );
});
