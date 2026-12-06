import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';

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

// Start recording an iOS simulator's screen into FILE. `simctl io recordVideo`
// writes the movie when it gets SIGINT, so `stop()` sends that and waits.
export async function recordSimulator(deviceId: string, file: string): Promise<Recording> {
  const child: ChildProcess = spawn(
    'xcrun',
    ['simctl', 'io', deviceId, 'recordVideo', '--codec=h264', '--force', file],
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
// crossed, and a blank band behind it could never read as flat.
export async function readBlankBands(
  video: string,
  band: {
    top: number;
    bottom: number;
    minBand: number;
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
      for (let x = from; x < BLANK_COLUMNS; x++) {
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
