// The words of changing an account's encryption key, on both apps (docs/cryptography.md,
// _rotating the DEK_): Settings → Account → Change encryption key, and the notice and gate
// a device shows until the library has been copied under the new one. The platform verb is
// passed in, "click" on web and "tap" on expo. Layout and tone classes stay per platform.
//
// What the words may promise is what the machine does. A new key protects what is stored
// and saved from now on. It does nothing about a copy someone already took, and the screen
// says so before the button. It also can't be undone, so everything a person needs to know
// comes before the lock and not after it.

import {
  type DataMoveMoving,
  type DataMoveProgress,
  formatStorageBytes,
  ROTATION_LIMIT,
} from '@stxapps/shared';

import type { DataMove } from '../hooks/use-data-move-runner';
import {
  RotatedSignInFailedError,
  RotationBlockedError,
  RotationSyncError,
  RotationUnconfirmedError,
  SamePasswordError,
} from './rotate-keys';

const count = (n: number) => n.toLocaleString('en');
const files = (n: number) => `${count(n)} ${n === 1 ? 'file' : 'files'}`;

export const KEY_CHANGE_COPY = {
  /** The row in Settings → Account, and the screen's title. */
  title: 'Change encryption key',
  row: 'Encrypt your library again under a new key, with a new password and recovery code.',

  // --- the first screen: what it is, then the proof and the new password ---------------
  intro:
    'Do this if someone could know or guess your password, an older one, or your recovery code. Your library is encrypted again under a new key, and you get a new password and a new recovery code.',
  /** What it doesn't do and what it costs, before anything is typed. */
  facts: [
    'Your other devices stop syncing and ask you to sign in with the new password. Syncing starts again once this is finished.',
    'It can’t be undone or cancelled once it starts.',
    'A copy of your library that someone already took stays readable with the old key.',
  ],
  /** `null` while the number isn't known: the line still says the whole library moves. */
  dataUse: (usedBytes: number | null) =>
    `This downloads and uploads your whole library${
      usedBytes === null ? '' : `, ${moveSize(usedBytes)} each way`
    }. Use Wi-Fi if your mobile data is limited. After that, your devices download images again as you view them.`,
  prepare: 'Continue',
  preparing: 'Getting ready…',

  // --- the second screen: save both, then the lock -------------------------------------
  saveTitle: 'Save your new password and recovery code',
  saveIntro:
    'Nothing has changed yet. Save both now. If you lose them, there is no other way into your account.',
  passwordLabel: 'Your new password',
  codeLabel: 'Your new recovery code',
  blocked: (n: number) =>
    `${count(n)} ${n === 1 ? 'change on this device isn’t' : 'changes on this device aren’t'} synced, because your storage is full. ${n === 1 ? 'It stays' : 'They stay'} on this device and ${n === 1 ? 'syncs' : 'sync'} once there’s room.`,
  checkLabel: 'Type your new password',
  checkHelp: 'Use the copy you saved. It checks that it works.',
  checkEmpty: 'Type your new password to continue.',
  checkMismatch: 'That doesn’t match. Check what you saved and try again.',
  ifThisDeviceStops:
    'If this device stops working before it’s finished, sign in on another one with your new password to finish there. Use the latest app, or app.bracemark.com.',
  commit: 'Change encryption key',
  committing: 'Changing your key…',
  cancel: 'Cancel',
  /** After leaving the second screen: a password manager may have saved the new ones. */
  cancelled:
    'Nothing changed. Keep using your current password and recovery code, and delete the new ones if you saved them.',

  // --- done ------------------------------------------------------------------------------
  done: 'Your key has been changed. Your old password and recovery code no longer work, so delete them.',
  doneNext: (verb: 'tab' | 'app') =>
    `This device is now encrypting your library again. You can keep using it, and changes sync when it’s finished. Keep ${verb === 'tab' ? 'this tab' : 'the app'} open.`,
  doneFinished: 'Your library is encrypted under the new key, and syncing is back.',
  signOutOthers: 'Sign out other devices',
  signOutOthersHelp:
    'If a device is lost, sign out your other devices. Each one erases its copy the next time it connects, including any changes it hasn’t synced.',
  signOutOthersDone: 'Your other devices have been signed out.',
  signOutOthersFailed: 'Could not sign out your other devices. Please try again.',
} as const;

/** The notice over the links and Settings, and the first-sync gate's screen. */
export const DATA_MOVE_COPY = {
  title: 'Finish changing your key',
  paused: 'Sync is paused until this is done.',
  continue: 'Continue on this device',
  tryNow: 'Try again',
  signOut: 'Sign out',
  passwordHelp: 'Enter your new password to continue on this device.',
  passwordLabel: 'Password',
  passwordEmpty: 'Enter your password.',
  passwordWrong: 'Incorrect password.',
  passwordFailed: 'Could not continue. Please try again.',
  opening: 'Checking…',
  unreadableRetry: 'Try again',
  unreadableAccept: (n: number) => `Finish without ${n === 1 ? 'it' : 'them'}`,
  /** Refusals elsewhere in the apps while a copy is unfinished. */
  exportNote:
    'Your key is still being changed, so files that aren’t on this device yet are left out. For a full backup, export again when it’s finished.',
  deleteBlocked: 'Your key is still being changed. You can delete your data once that’s finished.',
} as const;

/** "Sync is paused" for the browser extension, which can't copy anything itself. */
export const DATA_MOVE_ELSEWHERE_COPY = {
  detail: 'Your encryption key is being changed. Finish it in the Bracemark app.',
  open: 'Open Bracemark',
} as const;

/** What a move transfers, rounded the way a person reads it. Never "0 KB". */
export function moveSize(bytes: number): string {
  return bytes < 1024 * 1024 ? 'less than 1 MB' : `about ${formatStorageBytes(bytes)}`;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// How recent another device's last file has to be for it to count as working now. A file
// can take a while on a slow connection, so it isn't seconds.
export const MOVE_ACTIVE_MS = 5 * MINUTE;

function ago(ms: number): string {
  const [n, unit] =
    ms < HOUR
      ? [Math.max(1, Math.floor(ms / MINUTE)), 'minute']
      : ms < DAY
        ? [Math.floor(ms / HOUR), 'hour']
        : [Math.floor(ms / DAY), 'day'];
  return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
}

export interface DataMoveView {
  /** The bar, once there is a number for it. */
  meter: { done: number; total: number; text: string } | null;
  lines: string[];
  /** Which controls to draw. `password` stands in for Continue. */
  action: 'none' | 'continue' | 'password' | 'try-now' | 'unreadable';
}

/**
 * What the notice and the gate say. One function, so the two places and the two apps can't
 * disagree about when to offer the button.
 *
 * ⚠ WE CAN'T TELL A DEVICE THAT IS OFFLINE FROM ONE THAT IS GONE. Both are silent. So this
 * says when the last file was finished and leaves the decision to the person, and the
 * button is there every time: a wrong guess costs some data, never the library.
 */
export function dataMoveView(
  move: Pick<DataMove, 'status' | 'progress' | 'run' | 'unreadable' | 'newer' | 'needsPassword'>,
  { keepOpen, now = Date.now() }: { keepOpen: 'tab' | 'app'; now?: number },
): DataMoveView {
  const { status, progress, run } = move;
  const meter = meterOf(progress, status);

  if (run === 'running') {
    const finishing = progress?.phase === 'finishing';
    return {
      meter,
      lines: [
        finishing ? 'Finishing…' : 'Encrypting your library again.',
        `${DATA_MOVE_COPY.paused} Keep ${keepOpen === 'tab' ? 'this tab' : 'the app'} open.`,
      ],
      action: 'none',
    };
  }
  if (run === 'waiting') {
    return {
      meter,
      lines: [
        'The connection was lost or the server didn’t answer. This goes on by itself when it can.',
      ],
      action: 'try-now',
    };
  }
  if (run === 'failed') {
    return {
      meter,
      lines: [
        'Could not finish encrypting your library. Nothing is lost, and trying again picks up where it left off.',
      ],
      action: 'try-now',
    };
  }
  if (run === 'unreadable') {
    const n = move.unreadable;
    const { newer } = move;
    return {
      meter,
      lines: [
        newer === n
          ? `${files(n)} couldn’t be opened by this version of Bracemark. Everything else is done.`
          : `${files(n)} couldn’t be opened with your old key, so ${n === 1 ? 'it' : 'they'} can’t move to the new one. Everything else is done.`,
        // Said first, and as a maybe: a damaged file can look like a newer one, and then no
        // update helps.
        ...(newer > 0
          ? [
              `${newer === n ? (n === 1 ? 'It' : 'They') : `${count(newer)} of them`} may be from a newer version. Update this app and try again, or finish on a device that has the latest one.`,
            ]
          : []),
        `If you finish without ${n === 1 ? 'it' : 'them'}, ${n === 1 ? 'it’s' : 'they’re'} removed from all your devices.`,
      ],
      action: 'unreadable',
    };
  }

  const lines: string[] = [];
  if (status) {
    lines.push(whoIsWorking(status, now));
    // Half a listing has half the numbers.
    if (status.listed && status.left > 0) {
      lines.push(`This device will download and upload ${moveSize(status.leftBytes)}.`);
    }
  }
  lines.push(DATA_MOVE_COPY.paused);
  return {
    meter,
    lines,
    action: !status ? 'none' : move.needsPassword ? 'password' : 'continue',
  };
}

function whoIsWorking({ progress }: DataMoveMoving, now: number): string {
  if (!progress) return 'Another device started this. If it can’t finish, continue here.';
  const since = Math.max(0, now - progress.at);
  if (progress.mine) return `Last progress on this device: ${ago(since)}.`;
  return since < MOVE_ACTIVE_MS
    ? 'Another device is working on this. You can leave it to finish.'
    : `Last progress: ${ago(since)}. If that device can’t finish, continue here.`;
}

function meterOf(
  progress: DataMoveProgress | null,
  status: DataMoveMoving | null,
): DataMoveView['meter'] {
  const counts =
    progress ??
    (status?.listed ? { done: status.total - status.left, total: status.total } : undefined);
  if (!counts || counts.total === 0) return null;
  const { done, total } = counts;
  return { done, total, text: `${count(done)} of ${files(total)}` };
}

/** What a failed attempt says on either screen of the flow. Credential misses are the form's. */
export function keyChangeErrorText(err: unknown): string {
  if (err instanceof SamePasswordError) {
    return 'That’s your current password. Choose a new one, because whoever knows the old one could open the new key too.';
  }
  if (err instanceof RotationSyncError) {
    return 'This device couldn’t sync, and it has to before the key can change. Check your connection and try again.';
  }
  if (err instanceof RotationUnconfirmedError) {
    return 'We didn’t get an answer, so we can’t tell yet whether your key changed. Keep both passwords, check your connection, and try again.';
  }
  if (err instanceof RotatedSignInFailedError) {
    return 'Your key has been changed, but we couldn’t sign you in. Sign in with your new password to finish.';
  }
  if (err instanceof RotationBlockedError) {
    if (err.reason === 'unfinished') {
      return 'Your last key change is still being finished. You can change it again about a day after that’s done.';
    }
    if (err.reason === 'moved') {
      return 'Your key was just changed on another device. Nothing was changed here. Sign in with that password.';
    }
    const when =
      err.until === undefined
        ? 'later'
        : `after ${new Date(err.until).toLocaleDateString(undefined, { dateStyle: 'medium' })}`;
    return `You can change your key ${ROTATION_LIMIT.count} times in ${ROTATION_LIMIT.days} days. Try again ${when}. If you need it sooner, write to us from bracemark.com/support.`;
  }
  return 'Could not change your key. Nothing was changed. Please try again.';
}
