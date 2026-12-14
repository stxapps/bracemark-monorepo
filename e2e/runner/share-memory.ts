import { capture } from './process';

// SHARE-IOS-004's verdict: did each iOS share-extension sheet give its memory
// back before the next one opened? (docs/share-sheet.md, _the share extension
// has almost no memory to spare_, the ⚠ paragraph on "do not stack".)
//
// iOS keeps the share extension's process between shares, so a sheet whose
// teardown frees nothing leaves its whole React Native runtime resident, and the
// next sheet's `controller` mark opens that much higher. That is what the move
// to ExpoReactNativeFactory did unnoticed: about 70 MB a sheet on the simulator,
// Saved and Closed alike, until the third or fourth share on a phone met its
// 120 MB cap and the sheet vanished. The simulator has no cap, so it cannot say
// when a phone would die. But it reads GROWTH, and this growth is unmistakable:
// after the fix, four sheets in a row opened within ~1 MB of each other
// (measure/memory.ts makes the same simulator-reads-growth argument).
//
// The marks are the controller's own (BracemarkShareMemoryModule.logMark, in
// every build), read back from the simulator's persisted log after the sheets
// have run, so the case needs no process streaming beside Maestro.

export interface ShareMemoryMark {
  pid: number;
  // `controller`, `root`, `compose#1`, `saved#1`, `cleanup`, …
  label: string;
  footprintMb: number;
}

// How far a later sheet may open above the second one. The first is left out:
// a fresh process opens low (22.7 MB on the simulator, 2026-12-14) and the
// second pays the process's high-water mark (59.9 MB), which is not a leak. A
// leaked runtime is ~70 MB a sheet in a Debug build and still several times
// this limit in a release one, while four healthy sheets spread 1.1 MB.
export const SHEET_GROWTH_LIMIT_MB = 10;

const MARK = /^share-memory (\S+): footprint ([\d.]+) MB/;

// `log show --style ndjson`: one JSON object per line, then a summary object
// with no `eventMessage`. Lines that are not marks are skipped, so the predicate
// can stay wide.
export function parseShareMemoryLog(ndjson: string): ShareMemoryMark[] {
  const marks: ShareMemoryMark[] = [];
  for (const line of ndjson.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    const entry = JSON.parse(line) as { eventMessage?: unknown; processID?: unknown };
    if (typeof entry.eventMessage !== 'string' || typeof entry.processID !== 'number') continue;
    const match = MARK.exec(entry.eventMessage);
    if (!match) continue;
    marks.push({ pid: entry.processID, label: match[1], footprintMb: Number(match[2]) });
  }
  return marks;
}

export interface SheetReading {
  // Each sheet's `controller` footprint, in order.
  controllersMb: number[];
  // The largest rise of a later sheet over the second one.
  growthMb: number;
}

// Throws with the reason, so the case fails naming it; returns the numbers for
// the case's log otherwise. `paths` names how each sheet closed, in order — it
// is only used in messages, so a failed teardown says WHICH path skipped it.
export function assessShareSheets(marks: ShareMemoryMark[], paths: string[]): SheetReading {
  const sheets = paths.length;
  const controllers = marks
    .map((mark, index) => ({ mark, index }))
    .filter(({ mark }) => mark.label === 'controller');
  if (controllers.length !== sheets) {
    throw new Error(
      `expected ${sheets} share-extension sheets in the log, found ${controllers.length} \`controller\` marks`,
    );
  }

  // The leak only shows inside one process. A new process per sheet would read
  // flat whatever teardown does, so a run iOS did not keep proves nothing.
  const pids = new Set(marks.map((mark) => mark.pid));
  if (pids.size !== 1) {
    throw new Error(
      `the sheets ran in ${pids.size} processes (${[...pids].join(', ')}); iOS did not keep the ` +
        'share extension between shares, so this run cannot read a leak — rerun it',
    );
  }

  // Every sheet but the last must have torn down before the next one opened.
  // The last one's cleanup may land after the log is read.
  for (let sheet = 0; sheet < sheets - 1; sheet++) {
    const between = marks.slice(controllers[sheet].index + 1, controllers[sheet + 1].index);
    if (!between.some((mark) => mark.label === 'cleanup')) {
      throw new Error(
        `sheet ${sheet + 1} (${paths[sheet]}) never logged \`cleanup\` before sheet ${sheet + 2} ` +
          'opened: that path does not tear the runtime down (ShareViewController.cleanupAfterClose)',
      );
    }
  }

  const controllersMb = controllers.map(({ mark }) => mark.footprintMb);
  const baseline = controllersMb[1];
  const growthMb = Math.max(...controllersMb.slice(1).map((mb) => mb - baseline));
  if (growthMb > SHEET_GROWTH_LIMIT_MB) {
    throw new Error(
      `the share extension’s footprint climbed sheet by sheet: \`controller\` read ` +
        `${controllersMb.map((mb) => `${mb} MB`).join(' → ')} (sheets closed by ${paths.join(', ')}). ` +
        `A later sheet opened ${growthMb.toFixed(1)} MB above the second, over the ` +
        `${SHEET_GROWTH_LIMIT_MB} MB limit: a sheet’s runtime is staying resident`,
    );
  }
  return { controllersMb, growthMb };
}

// `log show --start` takes the simulator host's local time.
function localStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

export async function readShareMemoryLog(deviceId: string, since: Date): Promise<string> {
  const result = await capture('xcrun', [
    'simctl',
    'spawn',
    deviceId,
    'log',
    'show',
    '--start',
    localStamp(since),
    '--predicate',
    'subsystem == "com.bracemark.share" AND category == "memory"',
    '--style',
    'ndjson',
  ]);
  return result.stdout;
}
