import fs from 'node:fs';
import path from 'node:path';

import { render } from '@testing-library/react-native';

import { SwitcherCover } from './switcher-cover';

const mockSetCover = jest.fn();
jest.mock('expo-modules-core', () => ({
  ...jest.requireActual('expo-modules-core'),
  requireOptionalNativeModule: (name: string) =>
    name === 'BracemarkCover' ? { setCover: (...args: unknown[]) => mockSetCover(...args) } : null,
}));

const LIGHT = 0xffffffff | 0;
const DARK = 0xff0a0a0a | 0;
let mockBackground = '#ffffff';
jest.mock('uniwind', () => ({ useCSSVariable: () => mockBackground }));

let mockLocks: {
  status: string;
  appLock: { exists: boolean; unlocked: boolean };
  listLocks: Map<string, { locked: boolean }>;
};
jest.mock('@stxapps/expo-react', () => ({ useLocks: () => mockLocks }));

const locks = ({
  app = false,
  lists = [] as string[],
  status = 'ready',
  unlocked = false,
} = {}) => ({
  status,
  appLock: { exists: app, unlocked: !app || unlocked },
  listLocks: new Map(lists.map((id) => [id, { locked: !unlocked }])),
});

// iOS and Android spell the same colour as an unsigned and a signed int.
const lastCall = () => {
  const [enabled, background] = mockSetCover.mock.lastCall as [boolean, number | null];
  return [enabled, background === null ? null : background | 0];
};

beforeEach(() => {
  mockSetCover.mockClear();
  mockBackground = '#ffffff';
  mockLocks = locks();
});

it('covers for an app lock or a list lock, and for neither it does not', async () => {
  const { rerender } = await render(<SwitcherCover />);
  expect(lastCall()).toEqual([false, LIGHT]);

  mockLocks = locks({ app: true });
  await rerender(<SwitcherCover />);
  expect(lastCall()).toEqual([true, LIGHT]);

  mockLocks = locks({ lists: ['a'] });
  await rerender(<SwitcherCover />);
  mockLocks = locks();
  await rerender(<SwitcherCover />);
  expect(lastCall()).toEqual([false, LIGHT]);
});

it('covers for a list lock alone', async () => {
  mockLocks = locks({ lists: ['a'] });
  await render(<SwitcherCover />);
  expect(mockSetCover.mock.calls).toHaveLength(1);
  expect(lastCall()).toEqual([true, LIGHT]);
});

// Open changes in JS, too late for a picture taken on the way out (docs/locks.md).
it('covers while a lock is open, and says nothing when one opens or closes', async () => {
  mockLocks = locks({ app: true, lists: ['a'] });
  const { rerender } = await render(<SwitcherCover />);
  mockLocks = locks({ app: true, lists: ['a'], unlocked: true });
  await rerender(<SwitcherCover />);
  expect(mockSetCover.mock.calls).toHaveLength(1);
  expect(lastCall()).toEqual([true, LIGHT]);
});

it('says nothing until the locks are read', async () => {
  mockLocks = locks({ status: 'checking' });
  await render(<SwitcherCover />);
  expect(mockSetCover).not.toHaveBeenCalled();
});

it('sends the new colour when the theme changes', async () => {
  mockLocks = locks({ app: true });
  const { rerender } = await render(<SwitcherCover />);
  mockBackground = '#0a0a0a';
  await rerender(<SwitcherCover />);
  expect(mockSetCover).toHaveBeenCalledTimes(2);
  expect(lastCall()).toEqual([true, DARK]);
});

it('uncovers when it unmounts', async () => {
  mockLocks = locks({ app: true });
  const { unmount } = await render(<SwitcherCover />);
  await unmount();
  expect(lastCall()).toEqual([false, null]);
});

// The native halves, read as text: JS asks for the module as optional, so a name that
// doesn't match is a cover that never comes up, with nothing said.
const APP = path.join(__dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(APP, file), 'utf8');
const MODULE = 'modules/bracemark-cover';
const code = (file: string) => read(file).replace(/^\s*\/\/.*$/gm, '');
const swift = code(`${MODULE}/ios/BracemarkCoverModule.swift`);
const kotlin = code(`${MODULE}/android/src/main/java/com/bracemark/cover/BracemarkCoverModule.kt`);

test('both halves are registered under the name JS asks for, and not in the share extension', () => {
  const config = JSON.parse(read(`${MODULE}/expo-module.config.json`)) as {
    apple: { modules: string[] };
    android: { modules: string[] };
  };
  expect(config.apple.modules).toEqual([/class (\w+): Module/.exec(swift)?.[1]]);
  const pkg = /^package (\S+)/m.exec(kotlin)?.[1];
  expect(config.android.modules).toEqual([`${pkg}.${/class (\w+) : Module/.exec(kotlin)?.[1]}`]);
  for (const source of [swift, kotlin]) {
    expect(source).toContain('Name("BracemarkCover")');
    expect(source).toContain('Function("setCover")');
  }
  expect(read('app.config.ts')).toContain("'bracemark-cover'");
});

test('iOS covers on both ways out, inside the notification and with no fade', () => {
  expect(swift).toContain('observe(UIScene.willDeactivateNotification)');
  expect(swift).toContain('observe(UIScene.didEnterBackgroundNotification)');
  expect(swift).toContain('queue: nil');
  expect(swift).not.toMatch(/animate|UIViewPropertyAnimator/);
});

test('Android leaves screenshots alone, and the app that shared', () => {
  expect(kotlin).not.toContain('FLAG_SECURE');
  expect(kotlin).toContain('if (!isMain(activity)) return');
});
