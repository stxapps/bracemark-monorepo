// The JS half of the hold, and that the Swift half answers to it and always lets go.

import fs from 'node:fs';
import path from 'node:path';

import { holdBackgroundTime } from './background-time';

const mockBegin = jest.fn();
const mockEnd = jest.fn();
jest.mock('expo-modules-core', () => ({
  ...jest.requireActual('expo-modules-core'),
  requireOptionalNativeModule: (name: string) =>
    name === 'BracemarkBackgroundTime'
      ? { begin: (id: number) => mockBegin(id), end: (id: number) => mockEnd(id) }
      : null,
}));

it('gives each hold its own id, and ends it once', () => {
  const releaseA = holdBackgroundTime();
  const releaseB = holdBackgroundTime();
  const [[a], [b]] = mockBegin.mock.calls as [[number], [number]];
  expect(a).not.toBe(b);
  releaseA();
  releaseA();
  releaseB();
  expect(mockEnd.mock.calls).toEqual([[a], [b]]);
});

const APP = path.join(__dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(APP, file), 'utf8');

test('the module is registered under the name JS asks for, and not in the share extension', () => {
  const swift = read('modules/bracemark-background-time/ios/BracemarkBackgroundTimeModule.swift');
  const { apple } = JSON.parse(
    read('modules/bracemark-background-time/expo-module.config.json'),
  ) as { apple: { modules: string[] } };
  expect(apple.modules).toContain(/class (\w+): Module/.exec(swift)?.[1]);
  expect(swift).toContain('Name("BracemarkBackgroundTime")');
  // iOS kills an app that lets one expire unended. JS may be asleep by then.
  expect(swift).toMatch(/beginBackgroundTask\(withName: "[\w-]+"\) \{\s*self\.end\(id\)/);
  expect(read('app.config.ts')).toContain("'bracemark-background-time'");
});
