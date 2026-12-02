import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';

// How long the JS thread is blocked during an import, an export or a stretch of
// scrolling — the native half of the measurements behind docs/data-lifecycle.md,
// _main-thread cost_, and the links list's render cost (docs/e2e.md, _the render
// leg_).
// Web reads the browser's own `longtask` entries (e2e/measure/main-thread.ts);
// React Native has no Long Tasks API, so this measures the same thing the only
// way a JS runtime can see it from inside: a timer that should fire every
// frame, and how late it actually fires. A tick can't run while the thread is
// busy, so the lateness of the tick after a block IS the block, to within one
// frame.
//
// OFF unless the app starts it, and the app starts it only when the bundle was
// built with EXPO_PUBLIC_MEASURE_STALLS=1 — which only the measurement tool
// sets, in Metro's environment (e2e/measure/data-mobile.ts). A shipped build
// never runs the timer, and every export below is a no-op until
// `startStallProbe`.
//
// The window is the import or export run itself: its hook calls
// `beginStallWindow` when the run starts and `endStallWindow` when it settles
// (use-import-all-data.ts, use-export-all-data.ts). The render leg has no run to
// hang it on, so the links screen's measurement controls open and close it
// around the gestures (bracemark-expo components/measure-probe.tsx). The reading
// is published for those screens to render as text (`measure-stall-reading`),
// which is how the runner reads it back off the device's accessibility tree.

// A frame, as the probe counts it: what a tick's lateness is measured against,
// and the unit its dropped frames are counted in.
const FRAME_MS = 16;
// The timer's requested period. A frame on iOS. UNDER a frame on Android, on
// purpose: React Native fires timers there from the display's frame callback,
// and JavaTimerManager re-arms a repeating timer at `frameTimeMillis + interval`
// and fires it only when that is strictly less than a later frame's time, in
// whole milliseconds. At 60 Hz the frames truncate 16, 17, 17 ms apart, so a
// 16 ms timer missed every third frame on an idle thread and read about 18
// dropped frames a second of nothing (docs/e2e.md, _the render leg_, **the idle
// window**). 10 ms is due before every frame at 60 and 90 Hz and every second at
// 120, and a tick that lands on a frame reads as it always has. iOS keeps 16:
// it never had the floor, and 10 there read a warm scroll about a fifth higher
// on the same simulator, which would have broken its recorded readings.
const TICK_MS = Platform.OS === 'android' ? 10 : FRAME_MS;
// A block shorter than this isn't a long task, in the web API's sense and here.
const LONG_MS = 50;
// Fixed work for the calibration: iterations, not a duration, so a slower engine
// or device stretches it. A tenth of web's calibration loop (1.5e8, same body),
// because Hermes interprets where V8 compiles; multiply web's reading by 0.1 to
// compare the two engines on one machine.
const CALIBRATION_ITERATIONS = 1.5e7;
// `endStallWindowWhenQuiet`'s bar: the thread has gone this long without a
// block over LONG_MS, so whatever the gesture set off is done.
const QUIET_MS = 500;
// …and the most it waits for that, so a thread that never settles still reads.
const QUIET_CAP_MS = 10_000;
// The same cap for a window still waiting on its view's answer (`viewChanged`):
// a text search that matches nothing walks the whole library — about 3.3 s at
// 10,000 links on an AVD at the Mac's speed — and a phone or a bigger library is
// past QUIET_CAP_MS (docs/e2e.md, _the render leg_, **readings — search**).
const ANSWER_CAP_MS = 300_000;

export interface StallReading {
  label: string;
  wallMs: number;
  // The longest single block of the JS thread in the window.
  longestMs: number;
  // Every block's excess over LONG_MS, summed — web's total blocking time.
  blockingMs: number;
  // Blocks over LONG_MS.
  stalls: number;
  // Frames the JS thread missed: each gap's lateness in whole frames.
  // A scroll's jank is mostly blocks UNDER LONG_MS — a 30 ms cell mount per
  // frame never counts as a stall, and still halves the frame rate while
  // FlashList runs out of rendered rows — so this is the render leg's headline,
  // where `longestMs` is the data path's.
  droppedFrames: number;
  // The gaps the window saw (each fire, plus the one still open at the close),
  // by the frames each dropped: [none, 1, 2, 3 or more]. `droppedFrames` is
  // this histogram weighted, and the histogram is what tells a floor from jank:
  // an idle window whose drops are all single frames is the timer's cadence,
  // not the thread (docs/e2e.md, _the render leg_, **the idle window**).
  ticks: number;
  lateness: [number, number, number, number];
  // A window opened `fromViewChange` (the render leg's search windows): from the
  // links screen's view change to that view's rows committed. Absent when the
  // window saw no view change, or none was shown before it closed.
  answerMs?: number;
}

export interface StallCalibration {
  iterations: number;
  // The fixed work's own duration, timed around the loop.
  workMs: number;
  // What the probe saw of it — the positive control. A probe that reads far
  // less than `workMs` would report a false "no stall" for every run.
  probeMs: number;
}

export interface StallProbeState {
  calibration?: StallCalibration;
  last?: StallReading;
}

interface OpenWindow {
  label: string;
  start: number;
  longest: number;
  blocking: number;
  stalls: number;
  dropped: number;
  ticks: number;
  lateness: [number, number, number, number];
  // Opened `fromViewChange` and the view hasn't changed yet: nothing is counted
  // until it does, and the window restarts there.
  awaitingView: boolean;
  // The view the window is timing, and when it changed to it.
  view?: { id: number; at: number };
  answerMs?: number;
}

// The pure half, clock injected so the spec can drive it (stall-probe.spec.ts).
export function createStallMeter(now: () => number) {
  let last = now();
  let open: OpenWindow | null = null;
  // When the last block over LONG_MS ended (or the window opened, if later).
  let quietSince = last;

  // One gap between ticks. Its lateness is the gap less the frame it would have
  // waited anyway — the block, to within a frame — and its dropped frames that
  // lateness in whole frames.
  const observe = (gap: number) => {
    if (open === null) return;
    const late = gap - FRAME_MS;
    const frames = late >= FRAME_MS ? Math.floor(late / FRAME_MS) : 0;
    open.dropped += frames;
    open.ticks += 1;
    open.lateness[Math.min(frames, 3)] += 1;
    if (late <= LONG_MS) return;
    open.longest = Math.max(open.longest, late);
    open.blocking += late - LONG_MS;
    open.stalls += 1;
  };

  return {
    // One timer fire: how late was it?
    tick() {
      const t = now();
      const gap = t - last;
      observe(gap);
      if (gap - FRAME_MS > LONG_MS) quietSince = t;
      last = t;
    },
    // How long the thread has gone without a block over LONG_MS.
    quietFor(): number {
      return now() - quietSince;
    },
    isOpen(): boolean {
      return open !== null;
    },
    // `fromViewChange`: count nothing until the links screen's view changes, and
    // start the window there — so a search window holds the query's read and
    // render, not the typing that led up to it.
    begin(label: string, { fromViewChange = false }: { fromViewChange?: boolean } = {}) {
      const t = now();
      last = t;
      quietSince = t;
      open = {
        label,
        start: t,
        longest: 0,
        blocking: 0,
        stalls: 0,
        dropped: 0,
        ticks: 0,
        lateness: [0, 0, 0, 0],
        awaitingView: fromViewChange,
      };
    },
    // The links screen moved to view `id` (a new query): what `answerMs` times
    // from, and where a `fromViewChange` window starts.
    viewChanged(id: number) {
      if (open === null) return;
      const t = now();
      if (open.awaitingView) {
        const { label } = open;
        this.begin(label);
      }
      if (open === null) return;
      open.view = { id, at: t };
      open.answerMs = undefined;
    },
    // View `id`'s rows are committed. Only the view the window is timing counts,
    // and only its first showing: a page grown later is not the answer.
    viewShown(id: number) {
      if (open?.view?.id !== id || open.answerMs !== undefined) return;
      open.answerMs = Math.round(now() - open.view.at);
    },
    // Still owed an answer: the view hasn't changed yet, or hasn't been shown.
    awaitingAnswer(): boolean {
      return (
        open !== null &&
        (open.awaitingView || (open.view !== undefined && open.answerMs === undefined))
      );
    },
    // Closing counts the block still in progress: a run's LAST chunk settles
    // the promise that calls this before any tick has run after it, and without
    // this it would never be seen — the final stall of every run, dropped.
    // `label`, when given, closes only that window — so the calibration can't
    // close a run's window that opened meanwhile.
    end(label?: string): StallReading | null {
      if (open === null || (label !== undefined && open.label !== label)) return null;
      const t = now();
      observe(t - last);
      last = t;
      const reading: StallReading = {
        label: open.label,
        wallMs: Math.round(t - open.start),
        longestMs: Math.round(open.longest),
        blockingMs: Math.round(open.blocking),
        stalls: open.stalls,
        droppedFrames: open.dropped,
        ticks: open.ticks,
        lateness: open.lateness,
        ...(open.answerMs !== undefined ? { answerMs: open.answerMs } : {}),
      };
      open = null;
      return reading;
    },
  };
}

type Meter = ReturnType<typeof createStallMeter>;

let meter: Meter | null = null;
let state: StallProbeState = {};
const listeners = new Set<() => void>();

function publish(next: StallProbeState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function startStallProbe(): void {
  if (meter !== null) return;
  const running = createStallMeter(() => performance.now());
  meter = running;
  setInterval(() => running.tick(), TICK_MS);
  // Once, a moment after start-up has settled: the fixed work, run as its own
  // task so the ticks see it exactly as they would see an import's chunk.
  setTimeout(() => {
    // A run already measuring owns the window; skip rather than steal it.
    if (running.isOpen()) return;
    running.begin('calibration');
    setTimeout(() => {
      const started = performance.now();
      let sum = 0;
      for (let i = 0; i < CALIBRATION_ITERATIONS; i++) sum += i % 7;
      const workMs = performance.now() - started;
      // Read back so the loop can't be optimized away.
      if (sum < 0) throw new Error('unreachable');
      // Close after a few ticks have run, so the block is seen by a tick and
      // not only by `end()`'s pending-gap arm.
      setTimeout(() => {
        const reading = running.end('calibration');
        if (reading === null) return;
        publish({
          ...state,
          calibration: {
            iterations: CALIBRATION_ITERATIONS,
            workMs: Math.round(workMs),
            probeMs: reading.longestMs,
          },
        });
      }, 100);
    }, 50);
  }, 1500);
}

export function beginStallWindow(label: string, options?: { fromViewChange?: boolean }): void {
  meter?.begin(label, options);
}

// The links screen's view moved to `id`, and its rows for it are committed —
// bracemark-expo features/links/use-links.ts calls both, and they are no-ops
// until the probe has started (a shipped build never starts it).
export function noteViewChanged(id: number): void {
  meter?.viewChanged(id);
}

export function noteViewShown(id: number): void {
  meter?.viewShown(id);
}

export function endStallWindow(): void {
  const reading = meter?.end();
  if (reading) publish({ ...state, last: reading });
}

// The same, once the thread has been quiet for QUIET_MS (or QUIET_CAP_MS has
// passed). For a window whose gesture starts work that outlives it: a table
// that mounts its rows a slice a frame (bracemark-expo lib/use-progressive-
// count.ts) is still filling when its first row is on screen, which is what a
// flow can wait for — closed there, the window missed the rest of the fill.
export function endStallWindowWhenQuiet(): void {
  const running = meter;
  if (running === null || !running.isOpen()) return;
  const started = performance.now();
  // When the quiet wait began: at the press, or — for a window owed its view's
  // answer, which waits for that first, under the longer cap — at the answer.
  let quietFrom = started;
  let owed = running.awaitingAnswer();
  const check = () => {
    if (!running.isOpen()) return;
    const t = performance.now();
    if (owed) {
      if (running.awaitingAnswer() && t - started < ANSWER_CAP_MS) {
        setTimeout(check, TICK_MS);
        return;
      }
      owed = false;
      quietFrom = t;
    }
    if (running.quietFor() < QUIET_MS && t - quietFrom < QUIET_CAP_MS) {
      setTimeout(check, TICK_MS);
      return;
    }
    const reading = running.end();
    if (reading) publish({ ...state, last: reading });
  };
  check();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

// null when the probe was never started — the readout renders nothing.
export function useStallProbe(): StallProbeState | null {
  const current = useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
  return meter === null ? null : current;
}
