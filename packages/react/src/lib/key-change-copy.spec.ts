// What a device says while a key change is unfinished, and when it offers the button. The
// rule under all of it: we can't tell a device that is offline from one that is gone, so
// the button is there whenever this device isn't already at work, and the words never claim
// to know.

import type { DataMoveMoving } from '@stxapps/shared';

import type { DataMove } from '../hooks/use-data-move-runner';
import {
  dataMoveView,
  KEY_CHANGE_COPY,
  keyChangeErrorText,
  MOVE_ACTIVE_MS,
  moveSize,
} from './key-change-copy';
import {
  RotatedSignInFailedError,
  RotationBlockedError,
  RotationUnconfirmedError,
} from './rotate-keys';

const NOW = 1_900_000_000_000;
const MINUTE = 60_000;

const status = (patch: Partial<DataMoveMoving> = {}): DataMoveMoving => ({
  state: 'moving',
  dataEpoch: 1,
  listed: true,
  total: 100,
  totalBytes: 8 * 1024 * 1024,
  left: 40,
  leftBytes: 3 * 1024 * 1024,
  unreadable: 0,
  newer: 0,
  progress: null,
  ...patch,
});
type Shown = Parameters<typeof dataMoveView>[0];
const view = (patch: Partial<Shown> = {}) => {
  const move: Shown = {
    status: status(),
    progress: null,
    run: 'off',
    unreadable: 0,
    newer: 0,
    needsPassword: false,
    ...patch,
  };
  return dataMoveView(move, { keepOpen: 'tab', now: NOW });
};

describe('a device that isn’t copying', () => {
  it.each([
    ['nobody has yet', null, /Another device started this/],
    [
      'another device just did',
      { at: NOW - MOVE_ACTIVE_MS + 1, mine: false },
      /Another device is working on this/,
    ],
    [
      'another device went quiet',
      { at: NOW - 3 * 60 * MINUTE, mine: false },
      /Last progress: 3 hours ago.*continue here/,
    ],
    ['this device did', { at: NOW - MINUTE, mine: true }, /on this device: 1 minute ago/],
  ])('offers to continue when %s, and says so', (_, progress, line) => {
    const shown = view({ status: status({ progress }) });
    expect(shown.lines.join(' ')).toMatch(line);
    expect(shown.action).toBe('continue');
  });

  it('says what continuing here would transfer, once the count is whole', () => {
    expect(view().lines.join(' ')).toContain('about 3 MB');
    expect(view().meter).toMatchObject({ done: 60, total: 100, text: '60 of 100 files' });

    const counting = view({ status: status({ listed: false }) });
    expect(counting.lines.join(' ')).not.toContain('about');
    expect(counting.meter).toBeNull();
  });

  it('asks for the password when it doesn’t hold the old key', () => {
    expect(view({ needsPassword: true }).action).toBe('password');
  });

  // Offline: sync is paused is all that is known, and Continue couldn't start.
  it('offers nothing before the server has answered', () => {
    expect(view({ status: null })).toMatchObject({ meter: null, action: 'none' });
  });

  it('never dates another device’s progress in the future', () => {
    const shown = view({ status: status({ progress: { at: NOW + 5 * MINUTE, mine: true } }) });
    expect(shown.lines.join(' ')).toContain('1 minute ago');
  });
});

describe('a device that is copying', () => {
  const progress: DataMove['progress'] = { done: 1, total: 1, phase: 'copying' };

  it('counts its own files, and offers nothing to press', () => {
    const shown = view({ run: 'running', progress });
    expect(shown.meter?.text).toBe('1 of 1 file');
    expect(shown.action).toBe('none');
    expect(shown.lines.join(' ')).toContain('Keep this tab open');
  });

  it.each(['waiting', 'failed'] as const)('can be told to try now when %s', (run) => {
    expect(view({ run }).action).toBe('try-now');
  });

  it('says what finishing without a file means before it is pressed', () => {
    const shown = view({ run: 'unreadable', unreadable: 2 });
    expect(shown.action).toBe('unreadable');
    expect(shown.lines.join(' ')).toMatch(/2 files .*removed from all your devices/);
    expect(shown.lines.join(' ')).not.toContain('Update');
  });

  // An update may be all it takes, so it comes before the offer to lose the files. It may
  // also not be: the way out is there whatever the app's version.
  it.each([
    [1, 1, /1 file .* It may be from a newer version\. Update this app/],
    [3, 3, /3 files .* They may be from a newer version\. Update this app/],
    [3, 1, /3 files .*old key.* 1 of them may be from a newer version\. Update this app/],
  ])('says to update first when, of %s files, %s look newer', (unreadable, newer, words) => {
    const shown = view({ run: 'unreadable', unreadable, newer });
    expect(shown.lines.join(' ')).toMatch(words);
    expect(shown.lines.at(-1)).toMatch(/removed from all your devices/);
    expect(shown.action).toBe('unreadable');
  });
});

describe('the words before the change', () => {
  it('say what it transfers, whether or not the size is known', () => {
    expect(KEY_CHANGE_COPY.dataUse(500)).toContain('less than 1 MB each way');
    expect(KEY_CHANGE_COPY.dataUse(null)).toContain('your whole library.');
    expect(moveSize(5 * 1024 * 1024)).toBe('about 5 MB');
    expect(KEY_CHANGE_COPY.dataUse(300)).toContain('library, less than 1 MB each way.');
  });
});

describe('keyChangeErrorText', () => {
  // The three outcomes a person acts on differently: keep the old one, keep both, or use
  // the new one.
  it('never says nothing changed when that isn’t known', () => {
    const nothing = /Nothing was changed/;
    expect(keyChangeErrorText(new Error('any'))).toMatch(nothing);
    expect(keyChangeErrorText(new RotationUnconfirmedError())).not.toMatch(nothing);
    expect(keyChangeErrorText(new RotationUnconfirmedError())).toMatch(/Keep both passwords/);
    expect(keyChangeErrorText(new RotatedSignInFailedError())).not.toMatch(nothing);
    expect(keyChangeErrorText(new RotatedSignInFailedError())).toMatch(/new password/);
  });

  it('dates the limit when the server did', () => {
    const at = Date.UTC(2030, 0, 15, 12);
    expect(keyChangeErrorText(new RotationBlockedError('limit', at))).toContain('2030');
    expect(keyChangeErrorText(new RotationBlockedError('limit'))).toMatch(/Try again later/);
  });
});
