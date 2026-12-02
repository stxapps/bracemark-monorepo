import { createStallMeter } from './stall-probe';

// The stall probe's arithmetic, on a clock the spec moves by hand. Every way it
// can go wrong reads as good news — "no stall" — so each case below pins one way
// a real block could go unseen, and the first pins that one is seen at all.

function meterAt(start = 1000) {
  let t = start;
  const meter = createStallMeter(() => t);
  return {
    meter,
    // Let `ms` of wall time pass, ticking on schedule the whole way (idle thread).
    idle(ms: number) {
      for (let i = 0; i < ms; i += 16) {
        t += 16;
        meter.tick();
      }
    },
    // The thread is busy for `ms`: no tick can run until it is over.
    block(ms: number) {
      t += ms;
    },
    tick() {
      t += 16;
      meter.tick();
    },
  };
}

it('reads a block between two ticks as its length, to within a tick', () => {
  const clock = meterAt();
  clock.meter.begin('import');
  clock.idle(100);
  clock.block(400);
  clock.tick();
  clock.idle(100);

  const reading = clock.meter.end();
  expect(reading?.stalls).toBe(1);
  expect(reading?.longestMs).toBeGreaterThanOrEqual(400 - 16);
  expect(reading?.longestMs).toBeLessThanOrEqual(400 + 16);
  expect(reading?.blockingMs).toBe((reading?.longestMs ?? 0) - 50);
});

it('does not count a block a user would not feel as a stall', () => {
  const clock = meterAt();
  clock.meter.begin('export');
  clock.block(40);
  clock.tick();
  expect(clock.meter.end()).toMatchObject({ stalls: 0, longestMs: 0 });
});

// A scroll's jank: many blocks each under a stall, which the stall count reads as
// a clean run. The dropped frames are what see it — and an idle thread drops none.
it('counts the frames short blocks drop, which no stall shows', () => {
  const clock = meterAt();
  clock.meter.begin('scroll');
  clock.idle(160);
  for (let i = 0; i < 10; i++) {
    clock.block(32);
    clock.tick();
  }
  clock.idle(160);
  expect(clock.meter.end()).toMatchObject({ stalls: 0, droppedFrames: 20 });
});

// The run's LAST chunk resolves the promise whose `finally` closes the window,
// before any tick has run after it. Without the pending-gap arm in `end()` that
// block — often the longest, since it ends in the settle — was never observed.
it('counts the block still in progress when the window closes', () => {
  const clock = meterAt();
  clock.meter.begin('import');
  clock.idle(50);
  clock.block(900);

  expect(clock.meter.end()?.longestMs).toBeGreaterThanOrEqual(900 - 16);
});

it('counts nothing outside a window', () => {
  const clock = meterAt();
  clock.block(2000);
  clock.tick();
  clock.meter.begin('import');
  clock.idle(100);
  expect(clock.meter.end()).toMatchObject({ stalls: 0 });
});

// The calibration closes its window by label, so a run that opened one in the
// meantime keeps it — and its reading — instead of losing both to the
// calibration's timer.
it("leaves another label's window open", () => {
  const clock = meterAt();
  clock.meter.begin('import');
  expect(clock.meter.end('calibration')).toBeNull();
  expect(clock.meter.isOpen()).toBe(true);
  expect(clock.meter.end('import')?.label).toBe('import');
});

// A window closed at "quiet" must not close in the middle of a run of blocks:
// a table filling a slice a frame is a block, a frame, a block — and the quiet
// clock has to restart on each, or the window ends after the first slice.
it('counts quiet from the end of the last block, not from the window opening', () => {
  const { meter, idle, block, tick } = meterAt();
  meter.begin('settings-lists');
  idle(600);
  expect(meter.quietFor()).toBeGreaterThanOrEqual(600);

  block(200);
  tick();
  expect(meter.quietFor()).toBe(0);
  idle(300);
  expect(meter.quietFor()).toBeLessThan(500);
  // A short block — a frame dropped, no stall — leaves the quiet running.
  block(30);
  tick();
  idle(250);
  expect(meter.quietFor()).toBeGreaterThanOrEqual(500);
});

// The histogram tells a floor from jank: a timer that fires a frame late every
// other time on an idle thread drops exactly as many frames as a thread that is
// busy a frame at a time — the drops alone can't say which.
it('keeps how late each gap was, so a cadence reads apart from blocks', () => {
  const clock = meterAt();
  clock.meter.begin('idle');
  for (let i = 0; i < 10; i++) {
    clock.tick();
    clock.block(17);
    clock.tick();
  }
  clock.block(100);
  clock.tick();
  const reading = clock.meter.end();
  // 21 gaps, then the zero-length one still open at the close.
  expect(reading?.ticks).toBe(22);
  expect(reading?.lateness).toEqual([11, 10, 0, 1]);
  expect(reading?.droppedFrames).toBe(10 + 6);
});

// A search window is opened before the box is, and the typing is not the search:
// it counts from the view change the query makes, and times that view's answer.
it('starts a fromViewChange window at the view change, and times its answer', () => {
  const clock = meterAt();
  clock.meter.begin('search-none', { fromViewChange: true });
  // Typing: a block that must not be in the reading.
  clock.block(300);
  clock.tick();
  expect(clock.meter.awaitingAnswer()).toBe(true);

  clock.meter.viewChanged(4);
  clock.idle(64);
  clock.block(200);
  clock.tick();
  expect(clock.meter.awaitingAnswer()).toBe(true);
  // Another view's rows, or the same view shown again, are not the answer.
  clock.meter.viewShown(3);
  expect(clock.meter.awaitingAnswer()).toBe(true);
  clock.meter.viewShown(4);
  expect(clock.meter.awaitingAnswer()).toBe(false);
  clock.idle(64);
  clock.meter.viewShown(4);

  const reading = clock.meter.end();
  expect(reading?.answerMs).toBe(64 + 200 + 16);
  expect(reading?.stalls).toBe(1);
  expect(reading?.longestMs).toBeLessThan(300);
});

it('times no answer in a window that saw no view change', () => {
  const clock = meterAt();
  clock.meter.begin('scroll');
  clock.meter.viewShown(1);
  expect(clock.meter.awaitingAnswer()).toBe(false);
  expect(clock.meter.end()).not.toHaveProperty('answerMs');
});

// Ticks land on display frames, and frame times arrive in whole milliseconds:
// at 60 Hz the gaps run 16, 17, 17; at 120 Hz 8, 8, 9. Neither drops a frame,
// and a tick that does skip one — a 33 ms gap — drops exactly one.
it('reads a frame-paced thread as dropping nothing, at 60 Hz and at 120', () => {
  let t = 1000;
  const meter = createStallMeter(() => t);
  meter.begin('idle');
  for (let i = 0; i < 60; i++) {
    t += [16, 17, 17][i % 3];
    meter.tick();
  }
  for (let i = 0; i < 120; i++) {
    t += [8, 8, 9][i % 3];
    meter.tick();
  }
  expect(meter.end()).toMatchObject({ droppedFrames: 0, stalls: 0, longestMs: 0 });

  meter.begin('scroll');
  t += 33;
  meter.tick();
  expect(meter.end()?.droppedFrames).toBe(1);
});
