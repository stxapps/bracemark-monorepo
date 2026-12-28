import {
  type ApiClient,
  ApiError,
  dataMoveStatusEndpoint,
  readPasswordDoorEndpoint,
  readRecoveryDoorEndpoint,
} from '@stxapps/shared';

import { keyFileName, keyFileText, loadKeyFile } from './key-file';

const NOW = new Date('2030-02-03T04:05:06Z');
const door = { wrappedDek: 'aa', iv: 'bb' };

const apiWith = (recovery: () => Promise<unknown>) =>
  ({
    call: async (endpoint: unknown) => {
      if (endpoint === readPasswordDoorEndpoint) return { ...door, later: 'field' };
      if (endpoint === readRecoveryDoorEndpoint) return recovery();
      if (endpoint === dataMoveStatusEndpoint) return { state: 'open', dataEpoch: 2 };
      throw new Error('unexpected endpoint');
    },
  }) as unknown as ApiClient;

it('holds the two sealed copies of the key, and which key they are of', async () => {
  const file = await loadKeyFile(
    apiWith(async () => ({ wrappedDek: 'cc', iv: 'dd' })),
    'alice',
    NOW,
  );

  expect(JSON.parse(keyFileText(file))).toEqual({
    format: 1,
    kind: 'bracemark-key',
    username: 'alice',
    dataEpoch: 2,
    createdAt: NOW.toISOString(),
    password: door,
    recovery: { wrappedDek: 'cc', iv: 'dd' },
  });
});

it('is still worth having without a recovery code, but not without an answer', async () => {
  const none = apiWith(() => Promise.reject(new ApiError(404, '')));
  await expect(loadKeyFile(none, 'alice', NOW)).resolves.toMatchObject({ recovery: null });

  // "No code" and "we couldn't ask" are different files.
  const down = apiWith(() => Promise.reject(new ApiError(503, '')));
  await expect(loadKeyFile(down, 'alice', NOW)).rejects.toBeInstanceOf(ApiError);
});

it('keeps the username out of the file’s name', async () => {
  const file = await loadKeyFile(
    apiWith(async () => door),
    'alice',
    NOW,
  );
  expect(keyFileName(file)).toBe('bracemark-key-2030-02-03.json');
});
