import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assessShareSheets, parseShareMemoryLog, type ShareMemoryMark } from './share-memory';

const PATHS = ['Save', 'Close', 'swipe', 'Save', 'Close'];

function line(pid: number, message: string): string {
  return JSON.stringify({
    processID: pid,
    eventMessage: message,
    subsystem: 'com.bracemark.share',
  });
}

// One sheet's marks as the controller and JS log them, with its teardown.
function sheet(pid: number, controllerMb: number, cleanup = true): ShareMemoryMark[] {
  const marks: ShareMemoryMark[] = [
    { pid, label: 'controller', footprintMb: controllerMb },
    { pid, label: 'root', footprintMb: controllerMb + 3 },
    { pid, label: 'compose#1', footprintMb: controllerMb + 50 },
  ];
  if (cleanup) marks.push({ pid, label: 'cleanup', footprintMb: controllerMb + 65 });
  return marks;
}

test('reads the marks out of log show ndjson, skipping its summary and other lines', () => {
  const ndjson = [
    line(96412, 'share-memory controller: footprint 22.7 MB, available 0.0 MB, age 3.1 s'),
    line(96412, 'share-memory compose#1: footprint 112.7 MB, available 0.0 MB, js 7.1/12.0 MB'),
    line(96412, 'something else entirely'),
    JSON.stringify({ count: 3, finished: 1 }),
    '',
  ].join('\n');
  assert.deepEqual(parseShareMemoryLog(ndjson), [
    { pid: 96412, label: 'controller', footprintMb: 22.7 },
    { pid: 96412, label: 'compose#1', footprintMb: 112.7 },
  ]);
});

// The simulator, 2026-12-14, after the fix.
test('passes four healthy sheets after a fresh one', () => {
  const marks = [22.7, 59.9, 60.5, 61.0, 61.0].flatMap((mb, i) => sheet(1, mb, i < 4));
  const reading = assessShareSheets(marks, PATHS);
  assert.deepEqual(reading.controllersMb, [22.7, 59.9, 60.5, 61.0, 61.0]);
  assert.ok(Math.abs(reading.growthMb - 1.1) < 1e-9);
});

// The same simulator, the same day, before it: a runtime per sheet.
test('fails a sheet-by-sheet climb, naming the readings', () => {
  const marks = [124.4, 196.3, 267.7, 339.7, 411.2].flatMap((mb) => sheet(1, mb));
  assert.throws(
    () => assessShareSheets(marks, PATHS),
    /climbed sheet by sheet.*124\.4 MB → 196\.3 MB/s,
  );
});

test('fails a path that never tears down, naming it', () => {
  const marks = [22.7, 59.9, 60.5, 61.0, 61.0].flatMap((mb, i) => sheet(1, mb, i !== 2));
  assert.throws(() => assessShareSheets(marks, PATHS), /sheet 3 \(swipe\) never logged `cleanup`/);
});

test('refuses a run iOS did not keep in one process', () => {
  const marks = [22.7, 23.0, 22.9, 23.1, 22.8].flatMap((mb, i) => sheet(100 + i, mb));
  assert.throws(() => assessShareSheets(marks, PATHS), /ran in 5 processes/);
});

test('refuses a log missing a sheet', () => {
  const marks = [22.7, 59.9, 60.5, 61.0].flatMap((mb) => sheet(1, mb));
  assert.throws(() => assessShareSheets(marks, PATHS), /expected 5 .* found 4/);
});
