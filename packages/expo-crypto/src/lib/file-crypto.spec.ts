// The JS side of the whole-file crypto boundary. The bytes themselves never
// enter the JS heap — Swift CryptoKit / Kotlin javax.crypto read and write the
// blob frame path-to-path, tested on their own side (BlobFrame.{swift,kt}
// against contract-vectors.json; docs/testing.md, the native unit row). So what
// is testable here is exactly the boundary: what crosses it, and when.
//
// Three things, and all fail silently:
//   - the KEY crosses as HEX, because Hermes has no btoa and hex is already the
//     contract's byte encoding. A hex encoder that dropped a leading zero would
//     hand native a SHORTER key — which fails as "decrypt failed", per file,
//     with nothing pointing at the encoding.
//   - the BLOB PATH crosses as-is: it is what a blob is bound to, so any
//     rewrite of it here (a prefix, a scheme, the local file path instead) would
//     seal every upload to a path no reader asks for, and the failure would
//     surface only on the next device's download.
//   - the native module is resolved LAZILY. requireNativeModule throws outside a
//     prebuilt app, so a module-scope resolution would make merely importing
//     @stxapps/expo-crypto throw — in jest, and in any future non-prebuild
//     context. (This spec would be the first casualty, which is the point.)
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { bytesToHex } from '@stxapps/shared';

const mockNative = {
  encryptFile: jest.fn(async () => undefined),
  decryptFile: jest.fn(async () => undefined),
};
// Throws for any other name, the way expo-modules-core does for a module that
// was never registered — so asking for the wrong one fails here, loudly.
const mockRequireNativeModule = jest.fn((name: string) => {
  if (name !== 'BracemarkFileCrypto') throw new Error(`Cannot find native module '${name}'`);
  return mockNative;
});

jest.mock('expo-modules-core', () => ({
  requireNativeModule: (name: string) => mockRequireNativeModule(name),
}));

// A key whose hex is unforgiving: a leading zero byte, a low byte and a high one.
const KEY = new Uint8Array([0x00, 0x0f, 0xff, ...new Array(29).fill(0x42)]);
const KEY_HEX = bytesToHex(KEY);
const BLOB = 'files/img_1.enc';

// The memoized native handle is module-level state, so each test takes a fresh
// copy — otherwise "resolved lazily" is only ever true for the first test to run.
const freshFileCrypto = async () => {
  jest.resetModules();
  jest.clearAllMocks();
  return import('./file-crypto');
};

it('does NOT touch the native runtime at import time', async () => {
  await freshFileCrypto();
  expect(mockRequireNativeModule).not.toHaveBeenCalled();
});

it('resolves BracemarkFileCrypto once, on first use, and reuses it after', async () => {
  const { decryptFile, encryptFile } = await freshFileCrypto();

  await encryptFile('/tmp/a', '/tmp/a.enc', KEY, BLOB);
  expect(mockRequireNativeModule).toHaveBeenCalledWith('BracemarkFileCrypto');

  await decryptFile('/tmp/a.enc', '/tmp/a', KEY, BLOB);
  await encryptFile('/tmp/b', '/tmp/b.enc', KEY, BLOB);
  expect(mockRequireNativeModule).toHaveBeenCalledTimes(1);
});

describe('encryptFile', () => {
  it('hands native the key as full-width hex, and the paths and blob path untouched', async () => {
    const { encryptFile } = await freshFileCrypto();

    await encryptFile('/var/mobile/files/img.jpg', '/var/mobile/tmp/img.enc', KEY, BLOB);

    expect(mockNative.encryptFile).toHaveBeenCalledWith(
      '/var/mobile/files/img.jpg',
      '/var/mobile/tmp/img.enc',
      KEY_HEX,
      BLOB,
    );
    // 32 bytes → 64 hex chars, with the leading 0x00 spelled '00'.
    expect(KEY_HEX).toHaveLength(64);
    expect(KEY_HEX.startsWith('000fff')).toBe(true);
  });

  it('passes a file:// URI through as-is (the native side normalizes)', async () => {
    // expo-file-system hands out URIs, not paths; stripping or re-encoding the
    // scheme here would duplicate work the native side already does — and get it
    // wrong for anything with a space in it.
    const { encryptFile } = await freshFileCrypto();

    await encryptFile('file:///var/mobile/a%20b.jpg', 'file:///var/mobile/a%20b.enc', KEY, BLOB);

    expect(mockNative.encryptFile).toHaveBeenCalledWith(
      'file:///var/mobile/a%20b.jpg',
      'file:///var/mobile/a%20b.enc',
      KEY_HEX,
      BLOB,
    );
  });

  it('propagates a native failure to the caller', async () => {
    // The upload path has to know the temp .enc was never written; swallowing
    // this would PUT a missing or partial file.
    const { encryptFile } = await freshFileCrypto();
    mockNative.encryptFile.mockRejectedValueOnce(new Error('no such file'));

    await expect(encryptFile('/tmp/missing', '/tmp/out.enc', KEY, BLOB)).rejects.toThrow(
      'no such file',
    );
  });
});

describe('decryptFile', () => {
  it('hands native the key as full-width hex, and the paths and blob path untouched', async () => {
    const { decryptFile } = await freshFileCrypto();

    await decryptFile('/var/mobile/tmp/img.enc', '/var/mobile/files/img.jpg', KEY, BLOB);

    expect(mockNative.decryptFile).toHaveBeenCalledWith(
      '/var/mobile/tmp/img.enc',
      '/var/mobile/files/img.jpg',
      KEY_HEX,
      BLOB,
    );
  });

  it('propagates a failed tag to the caller', async () => {
    // A failed GCM tag on a downloaded blob — tampered, a wrong key, or a blob
    // served under another path — is the whole reason the native side writes to a
    // temp file and renames: the caller must see the rejection and treat the
    // download as failed, never the half-written plaintext.
    const { decryptFile } = await freshFileCrypto();
    mockNative.decryptFile.mockRejectedValueOnce(new Error('authentication failed'));

    await expect(decryptFile('/tmp/in.enc', '/tmp/out.jpg', KEY, BLOB)).rejects.toThrow(
      'authentication failed',
    );
  });

  // The sync engine skips a blob that does not open under its path and fails on
  // anything else, by `instanceof BlobUnreadableError` — the contract decryptEntity
  // keeps. Native names the two such failures only by their code (_the codes native
  // sends_, below, has where each platform's comes from). (Matched by name: the fresh
  // module registry has its own copy of the class.)
  it.each([
    ['a failed tag', 'ERR_DECRYPTION_FAILED'],
    ['a frame too short to hold one', 'ERR_TRUNCATED_BLOB'],
  ])('rejects %s as BlobUnreadableError for the blob path', async (_what, code) => {
    const { decryptFile } = await freshFileCrypto();
    const native = Object.assign(new Error('native'), { code });
    mockNative.decryptFile.mockRejectedValueOnce(native);

    await expect(decryptFile('/tmp/in.enc', '/tmp/out.jpg', KEY, BLOB)).rejects.toMatchObject({
      name: 'BlobUnreadableError',
      path: BLOB,
      cause: native,
    });
  });

  it('names an unknown version, with what native threw as its cause', async () => {
    const { decryptFile } = await freshFileCrypto();
    const native = Object.assign(new Error('unknown blob format version: 2'), {
      code: 'ERR_UNKNOWN_BLOB_FORMAT',
    });
    mockNative.decryptFile.mockRejectedValueOnce(native);

    await expect(decryptFile('/tmp/in.enc', '/tmp/out.jpg', KEY, BLOB)).rejects.toMatchObject({
      name: 'BlobVersionError',
      cause: native,
    });
  });
});

// The codes are the whole of what tells a damaged file from a fault of this device, and no
// jest run meets the native side. Android's once came from the class name, which R8 renames:
// right in every debug build and wrong in every release (found on a phone, 2026-12-30).
describe('the codes native sends', () => {
  const source = (path: string) => readFileSync(join(__dirname, '../..', path), 'utf8');
  const CODES = ['ERR_UNKNOWN_BLOB_FORMAT', 'ERR_TRUNCATED_BLOB', 'ERR_DECRYPTION_FAILED'];

  it('are written out on Android, every one', () => {
    const kotlin = source(
      'android/src/main/java/com/bracemark/filecrypto/BracemarkFileCryptoModule.kt',
    );
    for (const code of CODES) expect(kotlin).toContain(`"${code}"`);
    const made = [...kotlin.matchAll(/CodedException\(\s*([^,)]+)/g)].map((m) => m[1]);
    expect(made.length).toBeGreaterThanOrEqual(5);
    for (const first of made) expect(first).toMatch(/^"ERR_[A-Z_]+"$/);
  });

  // expo-modules-core on Apple: the class name less `Exception`, in upper snake case.
  it('are the class names on iOS', () => {
    const names = [
      ...source('ios/BracemarkFileCryptoModule.swift').matchAll(/class (\w+)Exception: Exception/g),
    ].map((m) => `ERR_${m[1].replace(/(.)([A-Z])/g, '$1_$2').toUpperCase()}`);
    for (const code of CODES) expect(names).toContain(code);
  });
});
