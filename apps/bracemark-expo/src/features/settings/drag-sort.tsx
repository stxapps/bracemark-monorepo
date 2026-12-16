// Touch drag-to-reorder for the settings tables — the native counterpart of the
// dnd-kit layer bracemark-web's Lists/Tags sections use. Both expo sections share
// this one hook: the Tags table drags on the vertical axis only, the Lists table
// adds the horizontal axis (indent = parent) on top of it.
//
// THE SPLIT THAT MAKES THIS CHEAP: worklets own what's CONTINUOUS, JS owns what's
// DISCRETE. The finger tracking, the lifted row's transform, and every other
// row's ±rowHeight shift run on the UI thread at 60fps with zero re-renders. But
// the two things a drag actually MEANS — which slot it would land in, and at what
// depth — are discrete and change a handful of times per drag, so an
// `useAnimatedReaction` hands them back to JS and the section recomputes the
// shared projection (@stxapps/shared `sync/tree-dnd.ts`) in render. That's why
// the tree math needs no worklet-ification and no row arrays cross the JSI
// boundary: the expensive thing stays smooth, the smart thing stays plain JS, and
// the pure helpers stay the identical ones web runs.
//
// ACTIVATION is a long press on a dedicated grip handle, both halves deliberate:
//  - the GRIP (not the row) keeps the rename TextInput and the kebab tappable,
//    the same reason web puts its dnd listeners only on the grip;
//  - the LONG PRESS is what lets the rows live inside the page ScrollView
//    (scroll-host.tsx) without fighting it — under 200ms a flick that starts on
//    the grip still scrolls the page, after it the pan claims the gesture
//    outright. It's also the platform idiom (Reminders, Files), and gives an
//    unambiguous "lifted" moment.
//
// Rows are assumed UNIFORM in height (they are — identical size-9 controls around
// a single-line input), so one measured `rowHeight` drives all the math; it's
// measured rather than hardcoded so Dynamic Type can't break it.
//
// THE DROP IS HELD UNTIL THE NEW ORDER RENDERS, not for a fixed time. Two things
// have to change for a drop to finish — the transforms go back to identity (UI
// thread) and the rows re-lay-out in their new order (a store write, a live-read
// re-run, a React commit) — and whichever happens alone is a visible glitch:
// transforms cleared over the OLD layout is every row snapping back to where it
// started until the read lands; the NEW layout under the old transforms is each
// row shifted twice. A timer can't pair them (the store round trip is tens of ms
// on a release build and several hundred on a dev one, so any fixed settle is
// wrong on one of them), so nothing here clears on a timer. The lifted row flies
// into its slot and everything then HOLDS that pose — which is pixel-for-pixel
// the order about to arrive — until `orderKey` changes, and the reset is sent
// from that commit's own layout effect, the closest JS gets to pairing them.
// It is NOT a pairing: the new layout still paints under the old transforms for
// a frame, because Reanimated won't commit the reset until the frame after
// React's mount (the layout effect below, and docs/editors.md, say why and why
// it stays). A drop that changes nothing (a no-op, the paywall, a failed write) never gets
// that commit, so the section says so (`onDrop`'s return) and the row is sent
// home instead; `COMMIT_TIMEOUT_MS` is the backstop for a write that resolves
// and still moves nothing.
//
// Not here, deliberately: haptics. `onPickUp` and `projectOffsetX` are exactly
// the seams a tick hangs off (pick-up, and each level change), but expo-haptics
// is a native module and a prebuild — a dependency decision, not a code one.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, type LayoutChangeEvent, Platform, View } from 'react-native';
import { Gesture, GestureDetector, type LegacyPanGesture } from 'react-native-gesture-handler';
import Animated, {
  clamp,
  type DerivedValue,
  type SharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
// The UI→JS hop lives here now: reanimated's `runOnJS` re-export is deprecated,
// and so is worklets' own `runOnJS` — `scheduleOnRN` is the current spelling
// (same thing, args passed inline instead of to a returned function).
// `scheduleOnUI` is its mirror, for the two resets the JS side decides on.
import { scheduleOnRN, scheduleOnUI } from 'react-native-worklets';
import { GripVertical } from 'lucide-react-native';

import { Icon } from '../../components/ui/icon';
import { useSettingsScroll } from './scroll-host';

// Row height until the first onLayout lands: a size-9 control plus py-1 either
// side, which is what both tables' rows measure.
const FALLBACK_ROW_HEIGHT = 44;
// Hold before the drag takes over from the page scroll.
const LONG_PRESS_MS = 200;
// How long the lifted row takes to fly into its slot on release (or back home,
// for a drop that changed nothing). Purely the landing's own duration — nothing
// is timed against the store; see the header.
const SETTLE_MS = 140;
// How long a landed drop waits for the rows to re-render before giving up and
// sending the row home. Only ever reached by a write that resolved without
// moving anything; generous because a dev build's read is slow and a row sent
// home early is exactly the snap-back the hold exists to prevent.
const COMMIT_TIMEOUT_MS = 1500;
// The neighbours' gap-opening shift, and the lifted row's indent slide.
const SHIFT_MS = 120;

// Whether a row's style may seed itself as idle without asking the UI thread.
// `useAnimatedStyle` runs the style worklet once on the JS thread at mount to
// get the first frame's style, and there every `.value` read is a synchronous
// round trip to the UI runtime. A Lists table of 109 rows paid 109 of them in
// one commit — 239 ms of `executeOnUIRuntimeSync` in a Hermes profile of the
// switch to it on a Pixel 8 emulator (docs/e2e.md, _the render leg_). The seed
// is only the first frame's guess: the mapper Reanimated starts on the UI
// runtime right after runs the same worklet for real and corrects it, so the
// seed can skip the reads and say idle — which is what nearly every mount is.
// The exception, a row remounting while a drop is still held (a dragged list's
// children come back), is drawn idle for that one frame. Not on web or under
// jest: both run the worklet on the JS thread for every frame, not just the
// first, and there it is the only run there is.
const SEED_IDLE_ON_JS = Platform.OS !== 'web' && process.env.JEST_WORKER_ID === undefined;
// Auto-scroll: the band at each end of the viewport that pulls the page, the px
// per frame at the very edge (eased in across the band), and the loop's period.
const EDGE_BAND = 72;
const EDGE_SPEED = 12;
const EDGE_FRAME_MS = 16;

export interface DragSortOptions {
  // Rows currently rendered. Changes mid-drag on the Lists table (the lifted
  // row's subtree is dropped while it travels), which is why it's a live prop
  // and not a start-of-drag snapshot.
  count: number;
  // The identity of the order (and, on Lists, the nesting) the rows are rendered
  // in — it must change when a drop's write lands and at no other time that
  // matters. A dropped row is held in its slot until this does (see the header).
  orderKey: string;
  // Set to the table's px-per-indent to get horizontal notifications (Lists);
  // omit for a vertical-only drag (Tags), which then never re-renders mid-drag.
  indentWidth?: number;
  // The lifted row's index, once the long press has claimed it. Only a section
  // that keeps its own drag state needs it (Lists maps it to an id, to drop that
  // row's descendants from the render).
  onPickUp?: (index: number) => void;
  // The discrete state changed mid-drag: the slot the row would take now, and
  // its horizontal travel in px. Answer with how far the lifted row should SLIDE
  // horizontally from its own indent — the Lists section runs the shared
  // projection and returns `(projectedDepth - ownDepth) * INDENT_WIDTH`, so the
  // row visibly steps between levels as it's dragged. Returning a px offset (not
  // a depth) keeps this hook free of any tree knowledge, and the section free of
  // shared-value plumbing.
  projectOffsetX?: (to: number, offsetX: number) => number;
  // Released: the slot it would take and its horizontal travel. Return the
  // write's promise when the drop changes the order — the row then stays in its
  // slot until `orderKey` moves, and goes home if the promise rejects. Return
  // nothing when it changes nothing (dropped where it started, refused by the
  // paywall) and the row goes home straight away.
  onDrop: (from: number, to: number, offsetX: number) => Promise<unknown> | void;
  // Fires once the drag is over and the transforms are back to identity — after
  // the new order has rendered, or after the row has gone home. Only a section
  // that keeps its own drag state (Lists, which excludes the lifted row's
  // subtree) needs it.
  onRelease?: () => void;
}

export interface DragSortRow {
  pan: LegacyPanGesture;
  style: ReturnType<typeof useAnimatedStyle>;
  onLayout: (e: LayoutChangeEvent) => void;
}

// What useDragRow needs from the table's hook — see `core` in useDragSort.
export interface DragRowCore {
  absoluteY: SharedValue<number>;
  active: SharedValue<number>;
  depthOffset: SharedValue<number>;
  dragY: DerivedValue<number>;
  dropTarget: SharedValue<number>;
  handleDrop: (from: number, to: number, offsetX: number) => void;
  handlePickUp: (index: number) => void;
  hostScrollY: SharedValue<number> | null;
  rowHeight: SharedValue<number>;
  scrollAtStart: SharedValue<number>;
  settling: SharedValue<boolean>;
  target: DerivedValue<number>;
  translationX: SharedValue<number>;
  translationY: SharedValue<number>;
}

export interface DragSort {
  // Index of the lifted row on the JS side; null when idle. Drives the section's
  // own state (which row to exclude, which to style as lifted) — never the
  // animations, which read the shared values directly.
  activeIndex: number | null;
  // Called by each row component (unconditionally, it's a hook): the grip's
  // gesture, the row's animated style, and the height measurement.
  useRow: (index: number) => DragSortRow;
  // The same, for a memoized row: stable for the hook's lifetime, so it can be a
  // prop, with `useDragRow(core, index)` called in the row.
  core: DragRowCore;
}

export function useDragSort(options: DragSortOptions): DragSort {
  const { count, indentWidth, orderKey } = options;
  const scroll = useSettingsScroll();
  // Capture the shared value alone, never the handle: worklets may close over
  // shared values, not over an object carrying JS methods. The handle itself is
  // reached through a ref, so every callback below — and therefore every row's
  // gesture — stays stable for the hook's lifetime.
  const hostScrollY = scroll?.scrollY ?? null;
  const scrollRef = useRef(scroll);
  scrollRef.current = scroll;

  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const active = useSharedValue(-1); // lifted row's index, UI-thread side
  const translationY = useSharedValue(0);
  const translationX = useSharedValue(0);
  const absoluteY = useSharedValue(0); // window coords, for the edge bands
  const scrollAtStart = useSharedValue(0);
  const rowHeight = useSharedValue(FALLBACK_ROW_HEIGHT);
  const depthOffset = useSharedValue(0); // lifted row's projected indent slide
  // Released: the finger is up and the row is flying to a slot, or sitting in it
  // waiting for the rows to re-render. False again only once `active` is -1.
  const settling = useSharedValue(false);
  // The slot the row was released over, frozen at release (-1 while the finger
  // is down). `target` below is derived from the row's travel, and a released
  // row's travel is an animation — without this the gap would follow the landing.
  const dropTarget = useSharedValue(-1);
  const rowCount = useSharedValue(count);

  // Written in an effect, not in render — Reanimated rejects render-phase writes.
  useEffect(() => {
    rowCount.value = count;
  }, [count, rowCount]);

  // Latest callbacks, so the gesture (rebuilt only when its row index moves)
  // never closes over a stale render's handlers.
  const handlers = useRef(options);
  handlers.current = options;

  // The page scrolls under the drag, so the finger's travel is its own
  // translation PLUS however far the content moved beneath it. Derived rather
  // than written in onUpdate because auto-scroll moves the content while the
  // finger holds still — there'd be no gesture event to recompute on.
  const dragY = useDerivedValue(
    () => translationY.value + ((hostScrollY?.value ?? 0) - scrollAtStart.value),
  );

  // Which slot the row would take. Uniform rows ⇒ whole steps of rowHeight.
  const target = useDerivedValue(() => {
    if (active.value < 0) return -1;
    if (dropTarget.value >= 0) return dropTarget.value;
    const steps = Math.round(dragY.value / rowHeight.value);
    return clamp(active.value + steps, 0, Math.max(0, rowCount.value - 1));
  });

  // The discrete half, handed to JS only when it actually changes. The
  // horizontal trigger is deliberately FINER than any depth threshold: half an
  // indent can't miss a level change (the shallowest threshold that exists is
  // 0.5), while costing at most a few callbacks per indent crossed. The real
  // depth is still the section's own `getProjection` over the px offset — this
  // only decides WHEN to ask.
  const notify = useCallback(
    (to: number, offsetX: number) => {
      const px = handlers.current.projectOffsetX?.(to, offsetX);
      if (px !== undefined) depthOffset.value = withTiming(px, { duration: SHIFT_MS });
    },
    [depthOffset],
  );
  useAnimatedReaction(
    () => {
      // Nothing to project once the finger is up: the depth was decided at the
      // release, and a row going home must not be re-projected on the way.
      if (active.value < 0 || settling.value) return null;
      const bucket = indentWidth ? Math.round(translationX.value / (indentWidth / 2)) : 0;
      return { to: target.value, bucket, offsetX: translationX.value };
    },
    (next, prev) => {
      if (!next) return;
      if (prev && next.to === prev.to && next.bucket === prev.bucket) return;
      scheduleOnRN(notify, next.to, next.offsetX);
    },
  );

  // --- auto-scroll ---------------------------------------------------------
  // A JS-side frame loop rather than reanimated's `scrollTo`: the page scroller
  // is keyboard-controller's composite, not an Animated.ScrollView a worklet can
  // be handed. It runs only while a row is lifted, and only near the ends.
  const edgeTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopAutoScroll = useCallback(() => {
    if (edgeTimer.current === null) return;
    clearInterval(edgeTimer.current);
    edgeTimer.current = null;
  }, []);
  const startAutoScroll = useCallback(() => {
    if (!scrollRef.current || edgeTimer.current !== null) return;
    edgeTimer.current = setInterval(() => {
      const host = scrollRef.current;
      if (!host) return;
      const { top, height } = host.viewport();
      if (height === 0) return;
      const y = absoluteY.value;
      const intoTop = top + EDGE_BAND - y;
      const intoBottom = y - (top + height - EDGE_BAND);
      const dy =
        intoTop > 0
          ? -EDGE_SPEED * Math.min(1, intoTop / EDGE_BAND)
          : intoBottom > 0
            ? EDGE_SPEED * Math.min(1, intoBottom / EDGE_BAND)
            : 0;
      if (dy !== 0) host.scrollBy(dy);
    }, EDGE_FRAME_MS);
    // `absoluteY` is a shared value — reading `.value` each tick is the point,
    // and it can't be a dependency (mutating it doesn't re-render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- lifecycle, JS side --------------------------------------------------
  // A row has been dropped and the drag isn't over yet: it is flying to its
  // slot, held there, or on its way home. The one thing the layout effect below
  // needs to know, and it has to be a ref — it's read during a commit.
  const dropped = useRef(false);
  // Which drop a late answer belongs to: a write that rejects after the NEXT
  // drag has started must not send that one home.
  const dropSeq = useRef(0);
  const commitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearCommitTimer = useCallback(() => {
    if (commitTimer.current === null) return;
    clearTimeout(commitTimer.current);
    commitTimer.current = null;
  }, []);

  const handlePickUp = useCallback(
    (index: number) => {
      Keyboard.dismiss(); // a rename field mid-edit would fight the drag
      setActiveIndex(index);
      scrollRef.current?.setScrollEnabled(false);
      startAutoScroll();
      handlers.current.onPickUp?.(index);
    },
    [startAutoScroll],
  );

  const handleRelease = useCallback(() => {
    stopAutoScroll();
    clearCommitTimer();
    dropped.current = false;
    scrollRef.current?.setScrollEnabled(true);
    setActiveIndex(null);
    handlers.current.onRelease?.();
  }, [stopAutoScroll, clearCommitTimer]);

  // Everything back to identity, at once. Assigning over the two animated values
  // also cancels whatever was running on them (the landing, the trip home).
  const reset = useCallback(() => {
    'worklet';
    active.value = -1;
    dropTarget.value = -1;
    settling.value = false;
    translationY.value = 0;
    translationX.value = 0;
    depthOffset.value = 0;
    // Shared values from the enclosing hook — created once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The drop changed nothing, so the layout the row left is the one it's still
  // in: fly it back there and let the neighbours close the gap, THEN reset —
  // over an unchanged layout the two poses are the same pixels.
  const goHome = useCallback(() => {
    'worklet';
    if (active.value < 0) return;
    dropTarget.value = active.value;
    depthOffset.value = withTiming(0, { duration: SETTLE_MS });
    translationY.value = withTiming(0, { duration: SETTLE_MS }, (finished) => {
      // Cancelled by `reset` — the order did change after all, and that path
      // has already released.
      if (!finished) return;
      reset();
      scheduleOnRN(handleRelease);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reset, handleRelease]);

  const sendHome = useCallback(
    (drop: number) => {
      if (!dropped.current || drop !== dropSeq.current) return;
      clearCommitTimer();
      scheduleOnUI(goHome);
    },
    [clearCommitTimer, goHome],
  );

  const handleDrop = useCallback(
    (from: number, to: number, offsetX: number) => {
      // The page stops chasing the finger the moment it lifts; scrolling stays
      // locked until the release so a stray touch can't yank the viewport.
      stopAutoScroll();
      // Before `onDrop`, not after: its write is what the commit below answers.
      dropped.current = true;
      const drop = ++dropSeq.current;
      const op = handlers.current.onDrop(from, to, offsetX);
      if (!op) {
        sendHome(drop);
        return;
      }
      // The section reports the failure (useOpRunner); this only un-drops the row.
      op.then(undefined, () => sendHome(drop));
      commitTimer.current = setTimeout(() => sendHome(drop), COMMIT_TIMEOUT_MS);
    },
    [stopAutoScroll, sendHome],
  );

  // THE OTHER HALF OF THE DROP: the rows have re-rendered in a new order, so the
  // transforms that were standing in for it have to go in the same breath. A
  // layout effect because that is the closest JS gets — the write to the UI
  // thread is queued inside the commit's own task, instead of a render or a
  // timer later. They still don't share a FRAME, and nothing here can make them:
  // Reanimated's commit hook has already stamped the hold pose onto the tree
  // this commit made, and it pauses its own commits until that tree mounts, so
  // the reset arrives, is recorded, and lands the frame AFTER the mount — one
  // frame of each row shifted twice, on every drop that lands. Not a missing
  // case to chase in this hook; the ways out and why none is taken are in
  // docs/editors.md.
  //
  // The effect also covers a commit that arrives mid-landing (a fast store) or
  // mid-trip-home (a slow one that outran the timeout): either way the new
  // layout is the truth now.
  useLayoutEffect(() => {
    if (!dropped.current) return;
    scheduleOnUI(reset);
    handleRelease();
    // `orderKey` is the whole trigger; the two callbacks are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderKey]);

  useEffect(
    () => () => {
      stopAutoScroll();
      clearCommitTimer();
      // Unmounted mid-hold (the user left the section): the commit that would
      // have unlocked the page is never coming.
      if (dropped.current) scrollRef.current?.setScrollEnabled(true);
    },
    [stopAutoScroll, clearCommitTimer],
  );

  // --- per-row wiring ------------------------------------------------------
  // Everything a row's gesture and style close over, in one object that keeps
  // its identity for the hook's lifetime: the shared values are created once and
  // the two handlers are stable callbacks. A row component can take it as a
  // prop and stay memoized, which is what lets a table mount in slices without
  // every slice re-rendering the rows already in (lists-section.tsx).
  const core = useMemo<DragRowCore>(
    () => ({
      absoluteY,
      active,
      depthOffset,
      dragY,
      dropTarget,
      handleDrop,
      handlePickUp,
      hostScrollY,
      rowHeight,
      scrollAtStart,
      settling,
      target,
      translationX,
      translationY,
    }),
    [
      absoluteY,
      active,
      depthOffset,
      dragY,
      dropTarget,
      handleDrop,
      handlePickUp,
      hostScrollY,
      rowHeight,
      scrollAtStart,
      settling,
      target,
      translationX,
      translationY,
    ],
  );
  const useRow = (index: number): DragSortRow => useDragRow(core, index);

  return { activeIndex, useRow, core };
}

// One row's half of the drag: the grip's gesture, the row's animated style, and
// its height measurement. A hook — call it unconditionally from the row.
export function useDragRow(core: DragRowCore, index: number): DragSortRow {
  const {
    absoluteY,
    active,
    depthOffset,
    dragY,
    dropTarget,
    handleDrop,
    handlePickUp,
    hostScrollY,
    rowHeight,
    scrollAtStart,
    settling,
    target,
    translationX,
    translationY,
  } = core;
  const pan = useMemo(
    () =>
      Gesture.Pan()
        .activateAfterLongPress(LONG_PRESS_MS)
        .onStart(() => {
          // The previous drop is still landing or held — its rows haven't
          // re-rendered, so every index here is about to change. This press is
          // dropped whole: the three callbacks below all test for a drag this
          // row owns, and this one never becomes one.
          if (active.value >= 0) return;
          active.value = index;
          dropTarget.value = -1;
          settling.value = false;
          translationY.value = 0;
          translationX.value = 0;
          depthOffset.value = 0;
          scrollAtStart.value = hostScrollY?.value ?? 0;
          scheduleOnRN(handlePickUp, index);
        })
        .onUpdate((e) => {
          if (active.value !== index || settling.value) return;
          translationY.value = e.translationY;
          translationX.value = e.translationX;
          absoluteY.value = e.absoluteY;
        })
        .onEnd(() => {
          if (active.value !== index || settling.value) return;
          scheduleOnRN(handleDrop, active.value, target.value, translationX.value);
        })
        .onFinalize(() => {
          // Nothing was ever lifted (the long press didn't land, or it landed
          // on top of a drop still in flight) — there's no state to unwind.
          if (active.value !== index || settling.value) return;
          // Fly the row into its slot and STOP there: nothing unwinds here.
          // The gap stays open and the row stays put until the JS side has an
          // answer — `reset` when the new order renders, `goHome` when there
          // won't be one (see the header for why this can't be a timer).
          const to = target.value;
          dropTarget.value = to;
          settling.value = true;
          // From where the row IS, which is `dragY`: the style below stops
          // adding the page's scroll delta once it's settling, so a landing
          // that started from the raw translation would jump by however far
          // the page auto-scrolled during the drag.
          translationY.value = dragY.value;
          translationY.value = withTiming((to - index) * rowHeight.value, {
            duration: SETTLE_MS,
          });
        }),
    // The row's own index is the only thing here that can change: everything
    // else is `core`'s, which keeps its identity for the table's lifetime (the
    // shared values are created once, the handlers are stable — they reach the
    // scroll host through a ref — and the section's own callbacks are read fresh
    // off `handlers.current` at call time). Listed so the rule can see it.
    [
      index,
      absoluteY,
      active,
      depthOffset,
      dragY,
      dropTarget,
      handleDrop,
      handlePickUp,
      hostScrollY,
      rowHeight,
      scrollAtStart,
      settling,
      target,
      translationX,
      translationY,
    ],
  );

  // Every branch returns the same style keys so no property is ever left
  // stranded at its last animated value.
  const style = useAnimatedStyle(() => {
    const idle = { transform: [{ translateY: 0 }, { translateX: 0 }, { scale: 1 }], zIndex: 0 };
    if (SEED_IDLE_ON_JS && !_WORKLET) return idle;
    if (active.value < 0) return idle;

    if (index === active.value) {
      return {
        transform: [
          // dragY, not translationY: the row is a child of the scrolling
          // content, so it has to out-travel the content to stay under the
          // finger. Once released it flies to a fixed slot instead.
          { translateY: settling.value ? translationY.value : dragY.value },
          { translateX: depthOffset.value },
          { scale: settling.value ? 1 : 1.02 },
        ],
        // Both axes of "on top": zIndex orders siblings on iOS, elevation on
        // Android (where it also casts the lift shadow — put down with the
        // row, since a held row can sit in its slot for a while).
        zIndex: 2,
        elevation: settling.value ? 0 : 4,
      };
    }

    // Everyone between the lifted row's old slot and its new one shifts by
    // exactly one row, opening the gap it will drop into.
    const shift =
      index > active.value && index <= target.value
        ? -rowHeight.value
        : index < active.value && index >= target.value
          ? rowHeight.value
          : 0;
    return {
      transform: [
        { translateY: withTiming(shift, { duration: SHIFT_MS }) },
        { translateX: 0 },
        { scale: 1 },
      ],
      zIndex: 0,
    };
  });

  const onLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const height = e.nativeEvent.layout.height;
      if (height > 0 && Math.abs(height - rowHeight.value) > 0.5) rowHeight.value = height;
    },
    // rowHeight is a shared value from the table's hook — created once.
    [rowHeight],
  );

  return { pan, style, onLayout };
}

// The wrapper every draggable row renders as. Uniwind styles reanimated
// components directly, so `className` works exactly as it does on a plain View.
export const DragRow: typeof Animated.View = Animated.View;

// The grip. Same footprint as the row's other controls, and the ONLY thing
// carrying the pan — web puts its dnd listeners only on the grip for the same
// reason: everything else in the row stays immediately tappable.
export function DragHandle({ pan }: { pan: LegacyPanGesture }) {
  return (
    <GestureDetector gesture={pan}>
      <View
        aria-label="Drag to reorder"
        className="size-9 items-center justify-center rounded-full"
      >
        <Icon as={GripVertical} className="size-4 text-muted-foreground" />
      </View>
    </GestureDetector>
  );
}
