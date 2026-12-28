// THE KEY FILE: the account's own key as our server holds it, wrapped under the password
// and under the recovery code, for a person to keep (docs/cryptography.md, _the key file_).
//
// It is what the api already hands to anyone who asks for the account's doors, so it opens
// nothing without the password or the recovery code, and it gives whoever holds it the same
// chance to guess them. ⚠ NOTHING READS IT BACK YET. The words around it must not promise a
// restore, and must not let anyone take it for the recovery code.

import {
  type ApiClient,
  ApiError,
  dataMoveStatusEndpoint,
  readPasswordDoorEndpoint,
  readRecoveryDoorEndpoint,
} from '@stxapps/shared';

export const KEY_FILE_FORMAT = 1;

export interface KeyFile {
  format: typeof KEY_FILE_FORMAT;
  kind: 'bracemark-key';
  username: string;
  /** How many times the key has changed. A file from an earlier one opens nothing now. */
  dataEpoch: number;
  createdAt: string;
  password: { wrappedDek: string; iv: string };
  /** Null for an account without a recovery code. */
  recovery: { wrappedDek: string; iv: string } | null;
}

export async function loadKeyFile(
  api: ApiClient,
  username: string,
  now: Date = new Date(),
): Promise<KeyFile> {
  const [password, recovery] = await Promise.all([
    api.call(readPasswordDoorEndpoint, { username }),
    api.call(readRecoveryDoorEndpoint, { username }).catch((err: unknown) => {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }),
  ]);
  // After the doors: if the key changed in between, this session has ended and the call
  // fails, so a file never pairs one key's number with another's doors.
  const { dataEpoch } = await api.call(dataMoveStatusEndpoint, {});
  const door = ({ wrappedDek, iv }: { wrappedDek: string; iv: string }) => ({ wrappedDek, iv });
  return {
    format: KEY_FILE_FORMAT,
    kind: 'bracemark-key',
    username,
    dataEpoch,
    createdAt: now.toISOString(),
    password: door(password),
    recovery: recovery && door(recovery),
  };
}

export const KEY_FILE_MIME = 'application/json';

/** The date and no username: a downloads folder is seen by more people than an app is. */
export function keyFileName({ createdAt }: KeyFile): string {
  return `bracemark-key-${createdAt.slice(0, 10)}.json`;
}

export function keyFileText(file: KeyFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

export const KEY_FILE_COPY = {
  title: 'Download key file',
  row: 'Keep a copy of your encrypted key, as our server holds it.',
  description:
    'A small file with your key, encrypted by your password and by your recovery code. It opens nothing without one of them.',
  /** ⚠ Both halves are load-bearing: not a recovery code, and nothing opens it today. */
  limits:
    'It isn’t a recovery code, and no version of Bracemark opens it. It’s a spare copy in case our server ever loses your key. Keep it private, because whoever has it can try to guess your password.',
  stale:
    'If you change your encryption key, download it again. An older file won’t open your library any more.',
  download: 'Download key file',
  saving: 'Preparing…',
  done: 'Your key file has been saved.',
  failed: 'Could not prepare your key file. Please try again.',
} as const;
