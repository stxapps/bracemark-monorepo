// Measurement bundles only: the JS-thread stall probe's surfaces (expo-react
// lib/stall-probe.ts). Every export here renders nothing in any other build,
// where the probe was never started — `useStallProbe()` is null there — so a
// shipped app carries the code and never draws it.
//
// The runner reads the probe back as TEXT off the accessibility tree (e2e/
// measure/native.ts, `readProbe`): the readout below is the only channel out of
// the app it has. The data path's windows are opened by the import and export
// hooks themselves; the render leg has no run to hang one on, so the links
// screen and the settings screen carry controls that open and close it around
// the gestures (docs/e2e.md, _the render leg_).

import { Pressable, View } from 'react-native';

import {
  beginStallWindow,
  endStallWindow,
  endStallWindowWhenQuiet,
  useStallProbe,
} from '@stxapps/expo-react';

import { cn } from '../lib/utils';
import { Text } from './ui/text';

// The labels the render leg opens a window under. A reading carries its label,
// and the runner refuses one that isn't the leg it just ran — a stale reading
// from the leg before reads exactly like a fresh one otherwise. Which is why the
// settings leg has a label per section rather than one for all three: its
// targets run back to back, and each would accept the last one's reading.
// The search leg's windows, one per query (e2e/measure/render-web.ts,
// SEARCH_QUERIES). Each is opened before the search box is, and starts counting
// only at the view change its query makes, so the typing is not in it; it ends
// once that view's rows are shown and the thread is quiet (lib/stall-probe.ts,
// `answerMs`).
const SEARCH_WINDOWS = ['search-every', 'search-topic', 'search-none'] as const;
// The views leg's windows, one per target (e2e/measure/render-web.ts, VIEW_TARGETS):
// a list and a tag picked in the sidebar. Timed like a search — from the view
// change, so opening the drawer is not in it, to that view's rows and quiet.
const VIEWS_WINDOWS = ['views-list', 'views-tag'] as const;
export const LINKS_WINDOWS = [
  'idle',
  'first-session',
  'late-previews',
  'scroll',
  'rail',
  'sidebar',
  'dialogs-move',
  'dialogs-tags',
  ...SEARCH_WINDOWS,
  ...VIEWS_WINDOWS,
] as const;
export const SETTINGS_WINDOWS = ['settings-about', 'settings-lists', 'settings-tags'] as const;

// The windows whose end waits for the JS thread to go quiet: the tree legs, whose
// rows mount a slice a frame (lib/use-progressive-count.ts), so the first row a
// flow can wait for is on screen while the rest are still coming; and the search
// windows and the views windows, whose read is still walking when the flow sees
// the topbar's new title. Not scroll or rail, whose readings are recorded against
// an end at the tap.
const QUIET_END: ReadonlySet<string> = new Set([
  'sidebar',
  'dialogs-move',
  'dialogs-tags',
  ...SEARCH_WINDOWS,
  ...VIEWS_WINDOWS,
  ...SETTINGS_WINDOWS,
]);
const FROM_VIEW_CHANGE: ReadonlySet<string> = new Set([...SEARCH_WINDOWS, ...VIEWS_WINDOWS]);
// The window the last begin press opened — what decides how `end` closes it.
let openLabel: string | null = null;

export function StallReadout({ className }: { className?: string }) {
  const probe = useStallProbe();
  if (probe === null) return null;
  return (
    <Text testID="measure-stall-reading" className={cn('text-xs text-muted-foreground', className)}>
      {JSON.stringify(probe)}
    </Text>
  );
}

// The render leg's window controls and its readout, floated in the screen's
// bottom-leading corner: on the links screen that is clear of the FAB
// (trailing) and of the swipe path down the middle, so no gesture the leg makes
// lands on them. `bottom-36`, not flush with the edge: the dialogs leg works the
// bulk bar, which takes the bottom ~130pt, and controls laid over its buttons
// took the flow's tap on Move to — the dialog never opened. `pointerEvents="box-none"` lets a touch beside the controls
// reach what is under them, and the readout takes none at all: on an iPhone's
// Export screen it wraps over the submit button, and the data leg's tap landed on
// the text and the export never started.
export function RenderMeasureControls({
  windows = LINKS_WINDOWS,
}: {
  windows?: readonly string[];
}) {
  const probe = useStallProbe();
  if (probe === null) return null;
  return (
    <View pointerEvents="box-none" className="absolute bottom-36 left-2 max-w-[45%] gap-1">
      <View pointerEvents="none">
        <StallReadout className="bg-background text-[8px]" />
      </View>
      {/* Wrapped: on a phone the row of labels is wider than the 45% it is given, and
          unwrapped it ran off the right edge, taking `end` with it (Galaxy S23,
          360dp) — the flow then failed on a control nothing could reach. */}
      <View className="flex-row flex-wrap gap-1">
        {windows.map((label) => (
          <Pressable
            key={label}
            testID={`measure-begin-${label}`}
            onPress={() => {
              openLabel = label;
              beginStallWindow(label, { fromViewChange: FROM_VIEW_CHANGE.has(label) });
            }}
            className="rounded bg-muted px-2 py-1"
          >
            <Text className="text-[10px]">{label}</Text>
          </Pressable>
        ))}
        <Pressable
          testID="measure-end"
          onPress={() =>
            openLabel !== null && QUIET_END.has(openLabel)
              ? endStallWindowWhenQuiet()
              : endStallWindow()
          }
          className="rounded bg-muted px-2 py-1"
        >
          <Text className="text-[10px]">end</Text>
        </Pressable>
      </View>
    </View>
  );
}
