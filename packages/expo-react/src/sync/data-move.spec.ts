// One file's trip between two keys on a device. The small files take the shared path, whose
// real-crypto spec is web-react's; what is only here is `files/`, which goes from file to
// file through native code. The native calls are stand-ins, so what is pinned is the order,
// the check before the upload, and that nothing is left behind: two of the four scratch
// files hold the user's file in the clear.

import { DataMoveSealError, DataMoveSizeError } from '@stxapps/shared';

import { copyUnderNewKey, withMoveLock } from './data-move';
import { getBlobToFile, putBlobFromFile } from './r2';

const mockDisk = new Map<string, string>();
jest.mock('../data/cache-files', () => ({
  newScratchFile: (name: string) => ({
    uri: name,
    get exists() {
      return mockDisk.has(name);
    },
    get size() {
      return mockDisk.get(name)?.length ?? 0;
    },
    info: () => ({ md5: `md5:${mockDisk.get(name)}`, size: mockDisk.get(name)?.length }),
    delete: () => mockDisk.delete(name),
  }),
}));
// A sealed file is `key|contents`, so what opened what can be read off the disk.
let mockDamage = (contents: string) => contents;
jest.mock('@stxapps/expo-crypto', () => ({
  newId: () => 'id',
  encryptFile: async (from: string, to: string, key: Uint8Array) => {
    mockDisk.set(to, `${key[0]}|${mockDamage(mockDisk.get(from) ?? '')}`);
  },
  decryptFile: async (from: string, to: string, key: Uint8Array) => {
    const [sealedWith, contents] = (mockDisk.get(from) ?? '').split('|');
    if (sealedWith !== String(key[0])) throw new Error('does not open');
    mockDisk.set(to, contents);
  },
}));
jest.mock('./r2', () => ({
  getBlobToFile: jest.fn(async (_url: string, file: { uri: string }) => {
    mockDisk.set(file.uri, '1|picture');
  }),
  putBlobFromFile: jest.fn(),
}));

const file = {
  path: 'files/f_a.enc',
  size: '2|picture'.length,
  get: { path: 'files/f_a.enc', url: 'https://blob.test/old', authorization: 'read' },
  put: { path: 'files/f_a.enc', url: 'https://blob.test/new', authorization: 'write' },
};
const copy = (patch = {}) =>
  copyUnderNewKey(new Uint8Array([1]), new Uint8Array([2]))({ ...file, ...patch });

let uploaded: string | undefined;
beforeEach(() => {
  mockDisk.clear();
  mockDamage = (contents) => contents;
  uploaded = undefined;
  jest.mocked(getBlobToFile).mockClear();
  jest
    .mocked(putBlobFromFile)
    .mockReset()
    .mockImplementation(async (_url, source) => {
      uploaded = mockDisk.get(source.uri);
      return 'receipt-1';
    });
});
afterEach(() => expect([...mockDisk.keys()]).toEqual([]));

it('uploads the same contents under the new key, and leaves nothing on the disk', async () => {
  await expect(copy()).resolves.toBe('receipt-1');
  expect(uploaded).toBe('2|picture');
  expect(jest.mocked(putBlobFromFile).mock.calls[0][2]).toBe('write');
});

it('uploads nothing when the new file doesn’t open to the same contents', async () => {
  mockDamage = () => 'pictura';
  await expect(copy()).rejects.toBeInstanceOf(DataMoveSealError);
  expect(putBlobFromFile).not.toHaveBeenCalled();
});

it('uploads nothing when the file isn’t the size it was signed for', async () => {
  await expect(copy({ size: 1 })).rejects.toBeInstanceOf(DataMoveSizeError);
  expect(putBlobFromFile).not.toHaveBeenCalled();
});

it('leaves nothing on the disk when the upload fails', async () => {
  jest.mocked(putBlobFromFile).mockReset().mockRejectedValue(new Error('refused'));
  await expect(copy()).rejects.toThrow('refused');
});

describe('withMoveLock', () => {
  it('runs one at a time, past a failure', async () => {
    const order: string[] = [];
    const first = withMoveLock(undefined, async () => {
      order.push('first');
      await Promise.resolve();
      order.push('first ends');
      throw new Error('stopped');
    });
    const second = withMoveLock(undefined, async () => order.push('second'));

    await expect(first).rejects.toThrow('stopped');
    await second;
    expect(order).toEqual(['first', 'first ends', 'second']);
  });

  it('never starts one that was stopped while it waited', async () => {
    const abort = new AbortController();
    const work = jest.fn();
    abort.abort();
    await expect(withMoveLock(abort.signal, work)).rejects.toThrow();
    expect(work).not.toHaveBeenCalled();
  });
});
