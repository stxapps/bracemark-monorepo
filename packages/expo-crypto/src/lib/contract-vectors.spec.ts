// Frozen-contract spec: asserts this platform's implementation against the
// golden vectors in @stxapps/shared (crypto/contract-vectors.ts) — the same vectors
// web-crypto asserts — so "web and native derive identical keys" is a test rather
// than a review claim. quick-crypto is shimmed onto Node primitives (see
// ../testing), so what's under test is OUR mapping/wire-format code, not the
// native library. The real quick-crypto meets the same vectors only on a device,
// through the dev-only /contract-vectors screen, and nothing runs either in CI.
// The vector file's header states both.
import { createCipheriv, createHash, hkdfSync } from 'node:crypto';

import { subtle } from 'react-native-quick-crypto';
import * as ed25519 from '@noble/ed25519';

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
import { deriveArgon2Hash } from './argon2';
import { decryptEntity, encryptEntity, packBlob } from './blob';
import {
  createAccount,
  rotateAccount,
  unlockAccount,
  unlockAccountWithRecovery,
  WrongPasswordError,
  WrongRecoveryCodeError,
} from './derive';
import { mlDsa87FromSeed } from './mldsa';

// Argon2id at the frozen params (64 MiB, t=3) runs a few times in this suite.
jest.setTimeout(120_000);

const door = {
  wrappedDek: hexToBytes(V.passwordDoor.wrappedDekHex),
  iv: hexToBytes(V.passwordDoor.ivHex),
};

const recoveryDoor = {
  wrappedDek: hexToBytes(V.recovery.wrappedDekHex),
  iv: hexToBytes(V.recovery.ivHex),
};

describe('frozen-contract vectors', () => {
  it('derives the contract password-KEK (salt + Argon2id param mapping)', async () => {
    const salt = deriveUserSalt(V.username);
    expect(bytesToHex(salt)).toBe(V.saltHex);

    const kek = await deriveArgon2Hash(V.password, salt);
    expect(bytesToHex(kek)).toBe(V.kekHex);
  });

  it('unlocks the contract account through the password door', async () => {
    const account = await unlockAccount(V.username, V.password, door);

    expect(account.ed25519PublicKey).toBe(V.publicKeyHex);
    expect(bytesToHex(account.encryptionKey)).toBe(V.encryptionKeyHex);
    expect((await account.signProof(V.signPayload)).ed25519).toBe(V.signatureHex);
    // The proof's other half, from the same DEK: the seed, the key and the pairing.
    const mlDsaKey = hexToBytes(await account.mlDsa87PublicKey());
    expect(createHash('sha256').update(mlDsaKey).digest('hex')).toBe(
      V.proofV2.mlDsa87PublicKeySha256Hex,
    );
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

  it('pins the documented intermediates (DEK, auth seed, recovery KEK)', async () => {
    // dekHex, authSeedHex and recovery.kekHex are INTERMEDIATES the pipeline
    // deliberately never exposes (they don't leave derive.ts), so nothing above
    // can contradict them — a drifting value would sit in the vector file as
    // wrong documentation. Assert them from the outside instead, without
    // widening the module's surface just for a test.

    // The password door really wraps THIS DEK under THIS KEK.
    const dek = await decrypt(
      hexToBytes(V.kekHex),
      { iv: door.iv, ciphertext: door.wrappedDek },
      dekWrapAad(DOOR_PASSWORD),
    );
    expect(bytesToHex(dek)).toBe(V.dekHex);

    // GCM authenticates, so a key that opens the recovery door IS the recovery
    // KEK; the unlock test above separately proves deriveRecoveryKek(code) opens
    // that same door. Together they pin deriveRecoveryKek(code) === kekHex.
    const dekViaRecovery = await decrypt(
      hexToBytes(V.recovery.kekHex),
      { iv: recoveryDoor.iv, ciphertext: recoveryDoor.wrappedDek },
      dekWrapAad(DOOR_RECOVERY),
    );
    expect(bytesToHex(dekViaRecovery)).toBe(V.dekHex);

    // Same argument from the public side of the keypair: authSeedHex is the
    // Ed25519 seed behind the ed25519PublicKey/signature the unlock test asserts.
    // (derive.ts wires @noble/ed25519's sha512 at import — see there.)
    const authSeed = hexToBytes(V.authSeedHex);
    expect(bytesToHex(ed25519.getPublicKey(authSeed))).toBe(V.publicKeyHex);
    expect(bytesToHex(ed25519.sign(utf8(V.signPayload), authSeed))).toBe(V.signatureHex);
  });

  it('decrypts the packed v1 contract blob under its path, and under no other', async () => {
    const key = hexToBytes(V.encryptionKeyHex);
    expect(bytesToHex(blobAad(V.blob.path))).toBe(V.blob.aadHex);

    // Decrypt through the real framer (unpackBlob, inside decryptEntity) so the
    // golden vector pins the actual wire-format code, not a hand-inlined slice.
    const packed = hexToBytes(V.blob.packedHex);
    expect(packed[0]).toBe(BLOB_FORMAT_V1);
    const plaintext = await decryptEntity(key, packed, V.blob.path);
    expect(new TextDecoder().decode(plaintext)).toBe(V.blob.plaintext);
    await expect(decryptEntity(key, packed, 'links/other.enc')).rejects.toThrow();

    // And this framer packs the same bytes: the vector's IV and AAD through
    // AES-GCM, then packBlob, is the vector. (aes.ts mints its IV, so the seal
    // goes to node's cipher directly with the vector's fixed one.)
    const cipher = createCipheriv('aes-256-gcm', key, hexToBytes(V.blob.ivHex));
    cipher.setAAD(blobAad(V.blob.path));
    const body = Buffer.concat([cipher.update(utf8(V.blob.plaintext)), cipher.final()]);
    const resealed = packBlob({
      iv: hexToBytes(V.blob.ivHex),
      ciphertext: new Uint8Array(Buffer.concat([body, cipher.getAuthTag()])),
    });
    expect(bytesToHex(resealed)).toBe(V.blob.packedHex);
  });

  it('canonicalizes every password row to the vector’s bytes', () => {
    // Under jest this is Node's ICU; the on-device screen holds Hermes to the
    // same rows (apps/bracemark-expo/src/app/contract-vectors.tsx).
    for (const { input, utf8Hex } of V.passwordCanonical) {
      expect(bytesToHex(utf8(canonicalizePassword(codePointsToString(input))))).toBe(utf8Hex);
    }
  });
});

describe('roundtrips', () => {
  it('createAccount mints a door its own unlockAccount opens', async () => {
    const created = await createAccount(V.username, V.password);
    const unlocked = await unlockAccount(V.username, V.password, created.passwordDoor);

    expect(unlocked.ed25519PublicKey).toBe(created.ed25519PublicKey);
    expect(bytesToHex(unlocked.encryptionKey)).toBe(bytesToHex(created.encryptionKey));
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

  it('AES-GCM roundtrips and binds the AAD', async () => {
    const key = hexToBytes(V.encryptionKeyHex);
    const data = utf8('some entity bytes');

    const blob = await encrypt(key, data, utf8('ctx'));
    await expect(decrypt(key, blob, utf8('ctx'))).resolves.toEqual(data);
    await expect(decrypt(key, blob, utf8('other'))).rejects.toThrow();
    await expect(decrypt(key, blob)).rejects.toThrow();
  });
});

// The hybrid proof's post-quantum half (docs/account.md, _the hybrid proof_).
// The shim is Node's OpenSSL and the app's is quick-crypto's, so a device still
// has to say the same: the /contract-vectors screen does.
describe('frozen-contract vectors: ML-DSA-87', () => {
  const seed = hexToBytes(V.proofV2.seedHex);

  it('forks the seed from the DEK under its own label', () => {
    const bytes = hkdfSync(
      'sha256',
      hexToBytes(V.dekHex),
      new Uint8Array(0),
      HKDF_INFO_MLDSA87_SEED,
      32,
    );
    expect(bytesToHex(new Uint8Array(bytes))).toBe(V.proofV2.seedHex);
  });

  it('derives the contract public key from the seed', async () => {
    const { publicKey } = await mlDsa87FromSeed(seed);
    expect(publicKey).toHaveLength(MLDSA87_PUBLIC_KEY_BYTES);
    expect(createHash('sha256').update(publicKey).digest('hex')).toBe(
      V.proofV2.mlDsa87PublicKeySha256Hex,
    );
  });

  it('signs a proof that verifies for this payload and this context only', async () => {
    const { publicKey, sign } = await mlDsa87FromSeed(seed);
    const signature = await sign(V.proofV2.payload);
    expect(signature).toHaveLength(MLDSA87_SIGNATURE_BYTES);

    const name = 'ML-DSA-87';
    const key = await subtle.importKey('raw-public', publicKey, { name }, false, ['verify']);
    const verify = (context: string, payload: string) =>
      subtle.verify({ name, context: utf8(context) }, key, signature, utf8(payload));
    const { payload } = V.proofV2;
    await expect(verify(AUTH_PROOF_V2_CONTEXT, payload)).resolves.toBe(true);
    await expect(verify('another-context', payload)).resolves.toBe(false);
    await expect(
      verify(AUTH_PROOF_V2_CONTEXT, payload.replace('sign-in', 'delete-account')),
    ).resolves.toBe(false);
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
      hexToBytes(V.previousDataKey.dataKeyHex),
      utf8('probe'),
      V.blob.path,
    );
    expect(new TextDecoder().decode(await decryptEntity(opened, probe, V.blob.path))).toBe('probe');

    const kek = hexToBytes(V.previousDataKey.kekHex);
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
