/**
 * @jest-environment node
 *
 * Frozen-contract spec: asserts the web implementation against the golden
 * vectors in @stxapps/shared (crypto/contract-vectors.ts) — the same vectors
 * @stxapps/expo-crypto asserts — so "web and native derive identical keys" is
 * a test rather than a review claim. What that does NOT cover (no CI runs this
 * yet; the expo side is shimmed) is spelled out in the vector file's header —
 * read it before citing this suite.
 *
 * Node env: the real Web Crypto lives at globalThis.crypto there, and hash-wasm
 * runs inline via the 'main' Argon2 runner (no Workers in jest).
 */
import { createHash, hkdfSync, webcrypto } from 'node:crypto';

import * as ed25519 from '@noble/ed25519';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';

import {
  AUTH_PROOF_V2_CONTEXT,
  BLOB_FORMAT_V1,
  blobAad,
  bytesToHex,
  canonicalizePassword,
  codePointsToString,
  CRYPTO_CONTRACT_VECTOR as V,
  dekWrapAad,
  deriveUserSalt,
  DOOR_PASSWORD,
  DOOR_RECOVERY,
  hexToBytes,
  HKDF_INFO_MLDSA87_SEED,
  MLDSA87_PUBLIC_KEY_BYTES,
  MLDSA87_SIGNATURE_BYTES,
  previousDataKeyAad,
  utf8,
} from '@stxapps/shared';

import { decrypt, encrypt } from './aes';
import { deriveArgon2Hash, setArgon2Runner } from './argon2';
import { decryptEntity, encryptEntity, packBlob } from './blob';
import {
  createAccount,
  regenerateRecoveryDoor,
  rotateAccount,
  unlockAccount,
  unlockAccountWithRecovery,
  WrongPasswordError,
  WrongRecoveryCodeError,
} from './derive';
import { mlDsa87FromSeed } from './mldsa';

// Argon2id at the frozen params (64 MiB, t=3) runs a few times in this suite.
jest.setTimeout(120_000);

beforeAll(() => setArgon2Runner('main'));

const door = {
  wrappedDek: hexToBytes(V.passwordDoor.wrappedDekHex),
  iv: hexToBytes(V.passwordDoor.ivHex),
};

const recoveryDoor = {
  wrappedDek: hexToBytes(V.recovery.wrappedDekHex),
  iv: hexToBytes(V.recovery.ivHex),
};

// Import a vector's raw hex as an AES-GCM key — the intermediates test needs to
// drive aes.ts directly, and this platform's keys are opaque key handles. The
// return type is left inferred: the spec tsconfig has no `dom` lib (types: jest
// + node), so the global name `CryptoKey` isn't in scope here — node's
// structurally identical webcrypto key satisfies aes.ts either way.
const aesKey = (hex: string) =>
  crypto.subtle.importKey('raw', hexToBytes(hex), { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);

// aes.ts mints its IV, so re-sealing a vector byte for byte goes to Web Crypto
// directly with the vector's fixed one.
const encryptWithIv = async (
  key: Awaited<ReturnType<typeof aesKey>>,
  plaintext: Uint8Array<ArrayBuffer>,
  ivHex: string,
  aad: Uint8Array<ArrayBuffer>,
) => {
  const iv = hexToBytes(ivHex);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plaintext),
  );
  return { iv, ciphertext };
};

describe('frozen-contract vectors', () => {
  it('derives the contract password-KEK (salt + Argon2id)', async () => {
    const salt = deriveUserSalt(V.username);
    expect(bytesToHex(salt)).toBe(V.saltHex);

    const kek = await deriveArgon2Hash(V.password, salt);
    expect(bytesToHex(new Uint8Array(kek))).toBe(V.kekHex);
  });

  it('unlocks the contract account through the password door', async () => {
    const account = await unlockAccount(V.username, V.password, door);

    expect(account.ed25519PublicKey).toBe(V.publicKeyHex);
    expect((await account.signProof(V.signPayload)).ed25519).toBe(V.signatureHex);
    // The proof's other half, from the same DEK: the seed, the key and the pairing.
    const mlDsaKey = hexToBytes(await account.mlDsa87PublicKey());
    expect(createHash('sha256').update(mlDsaKey).digest('hex')).toBe(
      V.proofV2.mlDsa87PublicKeySha256Hex,
    );

    // encryptionKey is a non-extractable CryptoKey, so prove it by USE: it must
    // decrypt the packed v1 contract blob (encrypted under the vector's raw
    // encryptionKeyHex). Decrypt through the real framer (unpackBlob, inside
    // decryptEntity) so the golden vector pins the actual wire-format code, not
    // a hand-inlined slice.
    const plaintext = await decryptEntity(
      account.encryptionKey,
      hexToBytes(V.blob.packedHex),
      V.blob.path,
    );
    expect(new TextDecoder().decode(plaintext)).toBe(V.blob.plaintext);
  });

  it('opens the contract blob under its path, and under no other', async () => {
    const key = await aesKey(V.encryptionKeyHex);
    expect(bytesToHex(blobAad(V.blob.path))).toBe(V.blob.aadHex);

    const packed = hexToBytes(V.blob.packedHex);
    expect(packed[0]).toBe(BLOB_FORMAT_V1);
    const plaintext = await decryptEntity(key, packed, V.blob.path);
    expect(new TextDecoder().decode(plaintext)).toBe(V.blob.plaintext);
    await expect(decryptEntity(key, packed, 'links/other.enc')).rejects.toThrow();

    // And this framer seals the same bytes: the vector's IV, through aes.ts and
    // packBlob, is the vector.
    const resealed = packBlob(
      await encryptWithIv(key, utf8(V.blob.plaintext), V.blob.ivHex, blobAad(V.blob.path)),
    );
    expect(bytesToHex(resealed)).toBe(V.blob.packedHex);
  });

  it('canonicalizes every password row to the vector’s bytes', () => {
    for (const { input, utf8Hex } of V.passwordCanonical) {
      expect(bytesToHex(utf8(canonicalizePassword(codePointsToString(input))))).toBe(utf8Hex);
    }
  });

  it('pins the documented intermediates (DEK, auth seed, recovery KEK)', async () => {
    // dekHex, authSeedHex and recovery.kekHex are INTERMEDIATES the pipeline
    // deliberately never exposes (they don't leave derive.ts), so nothing above
    // can contradict them — a drifting value would sit in the vector file as
    // wrong documentation. Assert them from the outside instead, without
    // widening the module's surface just for a test.

    // The password door really wraps THIS DEK under THIS KEK.
    const dek = await decrypt(
      await aesKey(V.kekHex),
      { iv: door.iv, ciphertext: door.wrappedDek },
      dekWrapAad(DOOR_PASSWORD),
    );
    expect(bytesToHex(dek)).toBe(V.dekHex);

    // GCM authenticates, so a key that opens the recovery door IS the recovery
    // KEK; the unlock test below separately proves deriveRecoveryKek(code) opens
    // that same door. Together they pin deriveRecoveryKek(code) === kekHex.
    const dekViaRecovery = await decrypt(
      await aesKey(V.recovery.kekHex),
      { iv: recoveryDoor.iv, ciphertext: recoveryDoor.wrappedDek },
      dekWrapAad(DOOR_RECOVERY),
    );
    expect(bytesToHex(dekViaRecovery)).toBe(V.dekHex);

    // Same argument from the public side of the keypair: authSeedHex is the
    // Ed25519 seed behind the ed25519PublicKey/signature the unlock test asserts.
    const authSeed = hexToBytes(V.authSeedHex);
    expect(bytesToHex(await ed25519.getPublicKeyAsync(authSeed))).toBe(V.publicKeyHex);
    expect(bytesToHex(await ed25519.signAsync(utf8(V.signPayload), authSeed))).toBe(V.signatureHex);
  });

  it('canonicalizes the password (trim + NFC) so equivalent encodings open one door', async () => {
    // Same-looking password in two Unicode encodings + surrounding whitespace,
    // written as \u escapes so the bytes are unambiguous: precomposed 'é'
    // (U+00E9) at create vs decomposed 'e' + combining acute (U+0301) at unlock.
    // Both must derive one KEK, or a user who set the password on one keyboard is
    // locked out on another (there is no reset).
    const created = await createAccount(V.username, 'café-secret-42');
    const unlocked = await unlockAccount(V.username, '  café-secret-42  ', created.passwordDoor);
    expect(unlocked.ed25519PublicKey).toBe(created.ed25519PublicKey);
  });

  it('rejects a wrong password as WrongPasswordError', async () => {
    await expect(unlockAccount(V.username, 'not the password', door)).rejects.toBeInstanceOf(
      WrongPasswordError,
    );
  });

  it('createAccount mints a door its own unlockAccount opens', async () => {
    const created = await createAccount(V.username, V.password);
    const unlocked = await unlockAccount(V.username, V.password, created.passwordDoor);
    expect(unlocked.ed25519PublicKey).toBe(created.ed25519PublicKey);
  });

  it('unlocks the same account through the RECOVERY door (identical ed25519PublicKey)', async () => {
    const account = await unlockAccountWithRecovery(V.recovery.code, recoveryDoor);
    // Same DEK unwrapped by a different door → same derived credential as the
    // password door above.
    expect(account.ed25519PublicKey).toBe(V.publicKeyHex);
  });

  it('rejects a wrong recovery code as WrongRecoveryCodeError', async () => {
    await expect(
      unlockAccountWithRecovery('00000000000000000000000000000000', recoveryDoor),
    ).rejects.toBeInstanceOf(WrongRecoveryCodeError);
  });

  it('createAccount with a recovery code mints both doors, and either opens the DEK', async () => {
    const code = V.recovery.code;
    const created = await createAccount(V.username, V.password, { recoveryCode: code });
    const recoveryDoor = created.recoveryDoor;
    if (!recoveryDoor) throw new Error('expected a recovery door');

    const viaPassword = await unlockAccount(V.username, V.password, created.passwordDoor);
    const viaRecovery = await unlockAccountWithRecovery(code, recoveryDoor);
    expect(viaRecovery.ed25519PublicKey).toBe(viaPassword.ed25519PublicKey);
  });

  it('regenerateRecoveryDoor re-wraps the same DEK under a new code (old code stops working)', async () => {
    const created = await createAccount(V.username, V.password, { recoveryCode: V.recovery.code });
    const newCode = 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ';
    const { recoveryDoor: rotated, account } = await regenerateRecoveryDoor(newCode, {
      kind: 'password',
      username: V.username,
      password: V.password,
      door: created.passwordDoor,
    });
    // The returned account is the SAME credential (DEK unchanged).
    expect(account.ed25519PublicKey).toBe(created.ed25519PublicKey);

    // New code opens the same account; the original code no longer fits the new blob.
    const viaNew = await unlockAccountWithRecovery(newCode, rotated);
    expect(viaNew.ed25519PublicKey).toBe(created.ed25519PublicKey);
    await expect(unlockAccountWithRecovery(V.recovery.code, rotated)).rejects.toBeInstanceOf(
      WrongRecoveryCodeError,
    );
  });
});

// The hybrid proof's post-quantum half (docs/account.md, _the hybrid proof_).
describe('frozen-contract vectors: ML-DSA-87', () => {
  const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const seed = hexToBytes(V.proofV2.seedHex);
  const context = utf8(AUTH_PROOF_V2_CONTEXT);
  const message = utf8(V.proofV2.payload);

  it('forks the seed from the DEK under its own label', () => {
    const bytes = hkdfSync(
      'sha256',
      hexToBytes(V.dekHex),
      new Uint8Array(0),
      HKDF_INFO_MLDSA87_SEED,
      32,
    );
    expect(bytesToHex(new Uint8Array(bytes))).toBe(V.proofV2.seedHex);
    expect(V.proofV2.seedHex).not.toBe(V.authSeedHex);
  });

  it('derives the contract public key from the seed', async () => {
    const { publicKey } = await mlDsa87FromSeed(seed);
    expect(publicKey).toHaveLength(MLDSA87_PUBLIC_KEY_BYTES);
    expect(sha256Hex(publicKey)).toBe(V.proofV2.mlDsa87PublicKeySha256Hex);
  });

  it('signs the contract payload: both halves, byte for byte', async () => {
    const authSeed = hexToBytes(V.authSeedHex);
    expect(bytesToHex(await ed25519.signAsync(message, authSeed))).toBe(
      V.proofV2.ed25519SignatureHex,
    );
    // The deterministic form, which only the library call can make: mldsa.ts
    // signs in the randomized one.
    const { secretKey } = ml_dsa87.keygen(seed);
    const signature = ml_dsa87.sign(message, secretKey, { context, extraEntropy: false });
    expect(sha256Hex(signature)).toBe(V.proofV2.mlDsa87SignatureSha256Hex);
  });

  it('signs a proof that verifies for this payload and this context only', async () => {
    const { publicKey, sign } = await mlDsa87FromSeed(seed);
    const signature = await sign(V.proofV2.payload);
    expect(signature).toHaveLength(MLDSA87_SIGNATURE_BYTES);
    expect(ml_dsa87.verify(signature, message, publicKey, { context })).toBe(true);

    const other = utf8(V.proofV2.payload.replace('sign-in', 'delete-account'));
    expect(ml_dsa87.verify(signature, other, publicKey, { context })).toBe(false);
    expect(ml_dsa87.verify(signature, message, publicKey)).toBe(false);
  });

  it('agrees with OpenSSL, which is what native signs with', async () => {
    // The specs' `lib` has no name for `raw-seed`; Node has had it since 24.7.
    const subtle = webcrypto.subtle as unknown as Record<
      'importKey' | 'getPublicKey' | 'sign' | 'verify',
      (...args: unknown[]) => Promise<never>
    >;
    const algorithm = { name: 'ML-DSA-87', context };
    const theirs = await subtle.importKey('raw-seed', seed, algorithm, false, ['sign']);
    const theirPublic = await subtle.getPublicKey(theirs, ['verify']);
    const ours = await mlDsa87FromSeed(seed);

    const native = new Uint8Array(await subtle.sign(algorithm, theirs, message));
    expect(ml_dsa87.verify(native, message, ours.publicKey, { context })).toBe(true);
    const web = await ours.sign(V.proofV2.payload);
    await expect(subtle.verify(algorithm, theirPublic, web, message)).resolves.toBe(true);
  });
});

// A key rotation: one platform seals the old data key, and any may have to open it.
describe('frozen-contract vectors: key rotation', () => {
  const sealed = {
    wrappedKey: hexToBytes(V.previousDataKey.wrappedKeyHex),
    iv: hexToBytes(V.previousDataKey.ivHex),
  };
  const newCode = 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ';

  // Seal under the vector's KEK what the pipeline must open from the DEK, and the same
  // the other way round.
  it('opens the contract’s sealed data key, and nothing sealed as a door', async () => {
    const account = await unlockAccount(V.username, V.password, door);
    const opened = await account.openPreviousDataKey(sealed);

    const probe = await encryptEntity(
      await aesKey(V.previousDataKey.dataKeyHex),
      utf8('probe'),
      V.blob.path,
    );
    expect(new TextDecoder().decode(await decryptEntity(opened, probe, V.blob.path))).toBe('probe');

    const kek = await aesKey(V.previousDataKey.kekHex);
    const asDoor = await encrypt(kek, hexToBytes(V.dekHex), dekWrapAad(DOOR_PASSWORD));
    await expect(
      account.openPreviousDataKey({ wrappedKey: asDoor.ciphertext, iv: asDoor.iv }),
    ).rejects.toThrow();
    const dataKey = await decrypt(
      kek,
      { iv: sealed.iv, ciphertext: sealed.wrappedKey },
      previousDataKeyAad(),
    );
    expect(bytesToHex(dataKey)).toBe(V.previousDataKey.dataKeyHex);
  });

  it.each([
    ['password', { kind: 'password', username: V.username, password: V.password, door }],
    ['recovery code', { kind: 'recovery', recoveryCode: V.recovery.code, door: recoveryDoor }],
  ] as const)('makes new keys from the %s, and passes the old data key on', async (_n, opener) => {
    const rotated = await rotateAccount(V.username, 'a new password', newCode, opener);

    expect(rotated.current.ed25519PublicKey).toBe(V.publicKeyHex);
    expect(rotated.next.ed25519PublicKey).not.toBe(V.publicKeyHex);

    // Either new secret opens the new root, and the old ones open nothing.
    const viaPassword = await unlockAccount(V.username, 'a new password', rotated.passwordDoor);
    const viaCode = await unlockAccountWithRecovery(newCode, rotated.recoveryDoor);
    expect(viaPassword.ed25519PublicKey).toBe(rotated.next.ed25519PublicKey);
    expect(viaCode.ed25519PublicKey).toBe(rotated.next.ed25519PublicKey);
    await expect(
      unlockAccount(V.username, V.password, rotated.passwordDoor),
    ).rejects.toBeInstanceOf(WrongPasswordError);

    // The new data key can't read the old library; the one it carries can.
    const blob = hexToBytes(V.blob.packedHex);
    await expect(decryptEntity(viaCode.encryptionKey, blob, V.blob.path)).rejects.toThrow();
    const previous = await viaCode.openPreviousDataKey(rotated.previousDataKey);
    const plaintext = await decryptEntity(previous, blob, V.blob.path);
    expect(new TextDecoder().decode(plaintext)).toBe(V.blob.plaintext);
  });
});
