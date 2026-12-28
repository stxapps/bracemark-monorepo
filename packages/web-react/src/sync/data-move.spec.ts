// One file's trip between two keys, over the real crypto. What must hold is about the file
// it writes: it opens with the new key, under its own path, and says what the old one said.
// After a key change it is the only copy there is.

import {
  BlobRequestError,
  BlobUnreadableError,
  BlobVersionError,
  DataMoveSizeError,
  utf8,
} from '@stxapps/shared';
import { decryptEntity, encryptEntity } from '@stxapps/web-crypto';

import { copyUnderNewKey, withMoveLock } from './data-move';
import { getBlob, putBlob } from './r2';

jest.mock('./r2', () => ({ getBlob: jest.fn(), putBlob: jest.fn() }));

const PATH = 'links/l_a.enc';
const get = { path: PATH, url: 'https://blob.test/old', authorization: 'read' };
const put = { path: PATH, url: 'https://blob.test/new', authorization: 'write' };

const newKey = () =>
  crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

let oldKey: CryptoKey;
let nextKey: CryptoKey;
let sealed: Uint8Array;
beforeEach(async () => {
  [oldKey, nextKey] = await Promise.all([newKey(), newKey()]);
  // With a field this version doesn't know: the copy is of bytes, not of an entity.
  sealed = await encryptEntity(oldKey, utf8('{"title":"A","fromLater":1}'), PATH);
  jest.mocked(getBlob).mockReset().mockResolvedValue(sealed);
  jest.mocked(putBlob).mockReset().mockResolvedValue('receipt-1');
});

const altered = (at: number, byte: number) => {
  const blob = sealed.slice();
  blob[at] = byte;
  return blob;
};

const copy = (size = sealed.length) =>
  copyUnderNewKey(oldKey, nextKey)({ path: PATH, size, get, put });

it('writes the same contents under the new key, and passes the receipt on', async () => {
  await expect(copy()).resolves.toBe('receipt-1');

  expect(getBlob).toHaveBeenCalledWith(get.url, 'read');
  const [url, body, authorization] = jest.mocked(putBlob).mock.calls[0];
  expect([url, authorization]).toEqual([put.url, 'write']);
  const opened = await decryptEntity(nextKey, body as Uint8Array, PATH);
  expect(new TextDecoder().decode(opened)).toBe('{"title":"A","fromLater":1}');
  await expect(decryptEntity(oldKey, body as Uint8Array, PATH)).rejects.toThrow();
});

it.each([
  ['a damaged file', () => altered(20, sealed[20] ^ 1), BlobUnreadableError],
  ['a file in a newer format', () => altered(0, 99), BlobVersionError],
])('uploads nothing for %s', async (_, blob, error) => {
  jest.mocked(getBlob).mockResolvedValue(blob());

  await expect(copy()).rejects.toBeInstanceOf(error);
  expect(putBlob).not.toHaveBeenCalled();
});

// The api signed a write of exactly the size it had listed.
it('uploads nothing when the file isn’t the size it was signed for', async () => {
  await expect(copy(sealed.length + 1)).rejects.toBeInstanceOf(DataMoveSizeError);
  expect(putBlob).not.toHaveBeenCalled();
});

it('tries a transfer again after a failure that can clear, and not after a refusal', async () => {
  jest.mocked(putBlob).mockRejectedValueOnce(new BlobRequestError('PUT', 503));
  await expect(copy()).resolves.toBe('receipt-1');
  expect(putBlob).toHaveBeenCalledTimes(2);

  jest.mocked(getBlob).mockReset().mockRejectedValue(new BlobRequestError('GET', 404));
  await expect(copy()).rejects.toBeInstanceOf(BlobRequestError);
  expect(getBlob).toHaveBeenCalledTimes(1);
});

it('runs the copy in one tab at a time, under a lock of its own', async () => {
  const request = jest.fn((_name: string, _options: unknown, work: () => unknown) => work());
  const had = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: { locks: { request } },
    configurable: true,
  });
  try {
    await expect(withMoveLock('alice', undefined, async () => 'ran')).resolves.toBe('ran');
    // Not the sync cycle's name: import and export both wait for that one.
    expect(request.mock.calls[0][0]).toBe('bracemark-data-move:alice');
  } finally {
    if (had) Object.defineProperty(globalThis, 'navigator', had);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
});
