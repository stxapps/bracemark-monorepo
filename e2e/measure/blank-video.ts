import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { capture } from '../runner/process';

// BLANK SPACE, read off a screen recording of a native scroll window
// (render-mobile.ts `--record`; docs/e2e.md, _the render leg_, **blank space**).
//
// Why a recording: the probe watches the JS thread, and blank space is the case
// where the UI thread scrolls on into cells JS has not rendered yet, so a quiet
// probe proves nothing about it. FlashList 2 dropped its blank-area tracking
// (`useBenchmark` reports JS frames only), and a page-script sampler on web read 0
// by construction. What the screen showed is the only honest source.
//
// How a frame is judged: decoded small and grey (BLANK_COLUMNS wide, BLANK_ROWS
// tall), each pixel row inside the list's band of the screen counts as EMPTY when
// it is one flat tone across. A run of empty rows taller than `minBand` of the
// screen's height is a blank band. Every link row draws a title line and a hairline
// rule, and a list row is shorter than the band, so painted rows never make one: a
// band is rows that were not drawn. The card layout's gutters are not one flat row
// across either, but its banners can be: only the list layout is calibrated.
//
// It reads the frames the encoder kept, and encoding is Mac CPU the simulator shares,
// so a recorded window's dropped frames are not comparable with an unrecorded one's.

const BLANK_COLUMNS = 120;
const BLANK_ROWS = 260;
// The most a pixel row may vary, in grey levels of 255, and still be flat.
const FLAT_RANGE = 6;
const FPS = 30;

export interface BlankVideoReading {
  frames: number;
  // frames holding a blank band, and the tallest band, as a share of the screen.
  blankFrames: number;
  worstBandPct: number;
  // where the tallest band was, in seconds into the recording, and a still of it.
  worstAtSec: number | null;
  worstStill?: string;
}

// A screen recording in progress, stopped by `stop()`.
export interface Recording {
  file: string;
  stop(): Promise<void>;
}

// Which of a simulator's screens to record: undefined for a one-screen device,
// which needs no `--display`. ⚠ THE iPHONE DUO HAS TWO, and simctl will not pick
// one: `screenshot` and `recordVideo` without `--display` fail with "Cannot
// choose between 2 displays" (Xcode 27.2, 2026-12-18), listing `--display=1  LCD
// (primary) 1398x2034` (the outer screen) and `--display=3  LCD-1 (primary-1)
// 2007x2853` (the inner one). `enumerate` reports both powered whichever way the
// device is folded, so the lit screen is found by looking: the one that is off
// is flat black. Upright only — a sideways inner screen can't be driven anyway
// (docs/app-drivers.md, _the iPhone Duo simulator_).
export async function simulatorDisplay(deviceId: string): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'measure-display-'));
  try {
    const probe = await capture(
      'xcrun',
      ['simctl', 'io', deviceId, 'screenshot', join(dir, 'probe.png')],
      { allowFailure: true },
    );
    if (!/Cannot choose between/i.test(probe.stderr)) return undefined;
    const ids = [...probe.stderr.matchAll(/--display=(\S+)\s/g)].map((match) => match[1]);
    const lit: string[] = [];
    for (const id of ids) {
      const file = join(dir, `display-${id}.png`);
      await capture('xcrun', ['simctl', 'io', deviceId, 'screenshot', `--display=${id}`, file]);
      if (await isLit(file)) lit.push(id);
    }
    if (lit.length !== 1) {
      throw new Error(
        `the simulator has ${ids.length} screens and ${lit.length} of them lit ` +
          `(${ids.join(', ')}); a recording needs exactly one`,
      );
    }
    return lit[0];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// A screen drawing anything at all: its screenshot, decoded tiny and grey, is
// not one flat tone.
async function isLit(image: string): Promise<boolean> {
  const ffmpeg = spawn(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-i', image].concat([
      '-vf',
      'scale=32:32,format=gray',
      '-f',
      'rawvideo',
      '-',
    ]),
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const chunks: Buffer[] = [];
  ffmpeg.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  const [code] = (await once(ffmpeg, 'exit')) as [number | null];
  if (code !== 0) throw new Error(`ffmpeg could not read ${image}`);
  const pixels = Buffer.concat(chunks);
  let min = 255;
  let max = 0;
  for (const value of pixels) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return pixels.length > 0 && max - min > FLAT_RANGE;
}

// Start recording an iOS simulator's screen into FILE — DISPLAY's, from
// `simulatorDisplay`, on a simulator with more than one. `simctl io recordVideo`
// writes the movie when it gets SIGINT, so `stop()` sends that and waits.
export async function recordSimulator(
  deviceId: string,
  file: string,
  display?: string,
): Promise<Recording> {
  const child: ChildProcess = spawn(
    'xcrun',
    [
      'simctl',
      'io',
      deviceId,
      'recordVideo',
      '--codec=h264',
      ...(display ? [`--display=${display}`] : []),
      '--force',
      file,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  // It prints "Recording started" on stderr once the first frame is in.
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('simctl recordVideo never started')), 15_000);
    const onData = (chunk: Buffer) => {
      if (/Recording started/i.test(chunk.toString())) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stderr?.on('data', onData);
    child.stdout?.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`simctl recordVideo exited ${code} before it started`));
    });
  });
  return {
    file,
    async stop() {
      const exited = once(child, 'exit');
      child.kill('SIGINT');
      await exited;
    },
  };
}

// Judge every frame of VIDEO (header). `top` and `bottom` bound the list's band of
// the screen, as fractions of its height, clear of the bars above and the FAB
// below; `minBand` is the shortest blank band that counts, likewise. `mask` is a
// rectangle of the band that draws over the list whatever it holds — the probe's
// readout and controls (components/measure-probe.tsx), lower leading corner — as
// fractions of the width and height: a pixel row through it is judged on the
// columns to its right only. Unmasked, the readout's text broke every pixel row it
// crossed, and a blank band behind it could never read as flat. `right` is where
// the list ends across the screen, as a fraction of the width (1 when absent):
// columns past it are not judged. The iPhone Duo's outer screen keeps a status
// strip down its trailing edge, beside the list, and its clock and Wi-Fi icons
// would break every pixel row they cross.
export async function readBlankBands(
  video: string,
  band: {
    top: number;
    bottom: number;
    minBand: number;
    right?: number;
    mask?: { right: number; top: number; bottom: number };
  },
): Promise<BlankVideoReading> {
  const ffmpeg = spawn(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      video,
      '-vf',
      `fps=${FPS},scale=${BLANK_COLUMNS}:${BLANK_ROWS},format=gray`,
      '-f',
      'rawvideo',
      '-',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const frameBytes = BLANK_COLUMNS * BLANK_ROWS;
  const first = Math.floor(band.top * BLANK_ROWS);
  const last = Math.ceil(band.bottom * BLANK_ROWS);
  const minRows = Math.ceil(band.minBand * BLANK_ROWS);
  const maskTop = band.mask ? Math.floor(band.mask.top * BLANK_ROWS) : BLANK_ROWS;
  const maskBottom = band.mask ? Math.ceil(band.mask.bottom * BLANK_ROWS) : BLANK_ROWS;
  const maskRight = band.mask ? Math.ceil(band.mask.right * BLANK_COLUMNS) : 0;
  const columns = Math.min(BLANK_COLUMNS, Math.floor((band.right ?? 1) * BLANK_COLUMNS));
  const reading: BlankVideoReading = {
    frames: 0,
    blankFrames: 0,
    worstBandPct: 0,
    worstAtSec: null,
  };
  let pending = Buffer.alloc(0);
  const judge = (frame: Buffer) => {
    let run = 0;
    let tallest = 0;
    for (let y = first; y < last; y++) {
      let min = 255;
      let max = 0;
      const row = y * BLANK_COLUMNS;
      const from = y >= maskTop && y < maskBottom ? maskRight : 0;
      for (let x = from; x < columns; x++) {
        const v = frame[row + x] ?? 0;
        if (v < min) min = v;
        if (v > max) max = v;
      }
      run = max - min <= FLAT_RANGE ? run + 1 : 0;
      if (run > tallest) tallest = run;
    }
    if (tallest >= minRows) {
      reading.blankFrames++;
      const pct = Math.round((tallest / BLANK_ROWS) * 1000) / 10;
      if (pct > reading.worstBandPct) {
        reading.worstBandPct = pct;
        reading.worstAtSec = Math.round((reading.frames / FPS) * 100) / 100;
      }
    }
    reading.frames++;
  };
  ffmpeg.stdout.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= frameBytes) {
      judge(pending.subarray(0, frameBytes));
      pending = pending.subarray(frameBytes);
    }
  });
  let stderr = '';
  ffmpeg.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const [code] = (await once(ffmpeg, 'exit')) as [number | null];
  if (code !== 0) throw new Error(`ffmpeg could not read ${video}: ${stderr.slice(0, 500)}`);
  if (reading.frames === 0) throw new Error(`${video} held no frames`);
  if (reading.worstAtSec !== null) {
    const still = video.replace(/\.\w+$/, '-worst.png');
    await capture('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-ss',
      String(reading.worstAtSec),
      '-i',
      video,
      '-frames:v',
      '1',
      still,
    ]);
    reading.worstStill = still;
  }
  return reading;
}
