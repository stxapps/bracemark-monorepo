import { render } from '@testing-library/react-native';

import { SwitcherCover } from './switcher-cover';

const mockSetCover = jest.fn();
jest.mock('expo-modules-core', () => ({
  ...jest.requireActual('expo-modules-core'),
  requireOptionalNativeModule: () => ({
    setCover: (...args: unknown[]) => mockSetCover(...args),
  }),
}));

const LIGHT = 0xffffffff | 0;
const DARK = 0xff0a0a0a | 0;
let mockBackground = '#ffffff';
jest.mock('uniwind', () => ({ useCSSVariable: () => mockBackground }));

let mockLocks: { status: string; appLock: { exists: boolean }; listLocks: Map<string, object> };
jest.mock('@stxapps/expo-react', () => ({ useLocks: () => mockLocks }));

const locks = ({ app = false, lists = [] as string[], status = 'ready' } = {}) => ({
  status,
  appLock: { exists: app },
  listLocks: new Map(lists.map((id) => [id, {}])),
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
