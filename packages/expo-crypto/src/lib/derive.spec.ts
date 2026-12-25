// The account pipeline's PROPERTIES, as distinct from its bytes — the sibling of
// web-crypto's derive.spec.ts, deliberately the same assertions. The two
// pipelines are one contract, so a property that holds on web and not here is a
// bug even where no golden vector reaches.
//
// contract-vectors.spec.ts pins the frozen values (salt, KEK, DEK, public key,
// signature) and covers create/unlock/recovery-unlock. This covers:
//
//   - the DOOR ROTATIONS. `changePasswordDoor` and `regenerateRecoveryDoor` are
//     reachable from settings and from the forgot-password flow, and had no spec
//     on this platform at all — yet a rotation writes a door the server then
//     serves back forever.
//   - "TIER-1" (docs/account.md): a rotation re-wraps the DEK and changes NOTHING
//     derived from it. Every already-synced blob was encrypted under the old
//     session's encryptionKey, so if a rotation quietly minted a fresh DEK the
//     user would keep their account and lose their library — with no error
//     anywhere, because the new keys are perfectly valid keys.
//   - the door is proved, not asserted: you cannot rotate a door you can't open.
//   - the DEK is RANDOM, not derived from the password.
//
// quick-crypto is shimmed onto node:crypto / hash-wasm under jest (see
// ../testing), so what runs here is our derivation order and wire framing.
import { subtle } from 'react-native-quick-crypto';
import * as ed25519 from '@noble/ed25519';

import {
  AUTH_PROOF_V2_CONTEXT,
  bytesToHex,
  CRYPTO_CONTRACT_VECTOR as V,
  DOOR_PASSWORD,
  DOOR_RECOVERY,
  generateRecoveryCode,
  hexToBytes,
  utf8,
} from '@stxapps/shared';

import {
  changePasswordDoor,
  createAccount,
  regenerateRecoveryDoor,
  unlockAccount,
  unlockAccountWithRecovery,
  WrongPasswordError,
  WrongRecoveryCodeError,
} from './derive';

// Argon2id at the frozen params (64 MiB, t=3) runs many times in this suite.
jest.setTimeout(300_000);

const PASSWORD = V.password;
const NEW_PASSWORD = 'a completely different passphrase';

describe('createAccount', () => {
  it('roots the account in a RANDOM DEK, not in the password', async () => {
    // Two accounts, byte-identical inputs. If the DEK were derived from
    // (username, password) they would collapse onto one identity — every user
    // who picked the same password sharing keys, and the wrapped door blob
    // (served pre-auth to anyone who names a username) becoming a password
    // oracle anyone could check offline against a known plaintext.
    const [a, b] = await Promise.all([
      createAccount(V.username, PASSWORD),
      createAccount(V.username, PASSWORD),
    ]);

    expect(a.ed25519PublicKey).not.toBe(b.ed25519PublicKey);
    expect(a.encryptionKey).not.toEqual(b.encryptionKey);
    expect(a.passwordDoor.wrappedDek).not.toEqual(b.passwordDoor.wrappedDek);
  });

  it('tags each door with its own doorType', async () => {
    // The tag is what the caller persists as the `account_keys` row's kind, and
    // what dekWrapAad binds the ciphertext to — a swap here would write a row
    // that no unwrap path can ever open.
    const created = await createAccount(V.username, PASSWORD, { recoveryCode: V.recovery.code });

    expect(created.passwordDoor.doorType).toBe(DOOR_PASSWORD);
    expect(created.recoveryDoor?.doorType).toBe(DOOR_RECOVERY);
  });

  it('omits the recovery door when no code is given (recovery is skippable)', async () => {
    const created = await createAccount(V.username, PASSWORD);
    expect(created.recoveryDoor).toBeUndefined();
    expect('recoveryDoor' in created).toBe(false);
  });

  it('mints a keypair whose signatures verify under its own ed25519PublicKey', async () => {
    // The contract vector pins ONE seed's key and signature; this pins the
    // pairing itself, for a random DEK. It also exercises the sync verify path,
    // which only works because derive.ts wires @noble/ed25519's sha512 at import
    // — React Native has no Web Crypto for the library to find.
    const account = await createAccount(V.username, PASSWORD);
    const { ed25519: signature } = await account.signProof('bracemark-request-body');

    expect(
      ed25519.verify(
        hexToBytes(signature),
        utf8('bracemark-request-body'),
        hexToBytes(account.ed25519PublicKey),
      ),
    ).toBe(true);
  });

  it('signs a proof with both keys, over the same payload', async () => {
    const account = await createAccount(V.username, PASSWORD);
    const payload = V.proofV2.payload;
    const { ed25519: ed, mlDsa87 } = await account.signProof(payload);
    expect(
      ed25519.verify(hexToBytes(ed), utf8(payload), hexToBytes(account.ed25519PublicKey)),
    ).toBe(true);
    const key = hexToBytes(await account.mlDsa87PublicKey());
    const name = 'ML-DSA-87' as const;
    const pub = await subtle.importKey('raw-public', key, { name }, false, ['verify']);
    const algorithm = { name, context: utf8(AUTH_PROOF_V2_CONTEXT) } as const;
    await expect(subtle.verify(algorithm, pub, hexToBytes(mlDsa87), utf8(payload))).resolves.toBe(
      true,
    );
  });

  it('binds the password door to the USERNAME, via the salt', async () => {
    // deriveUserSalt folds the username in, so the same password under a
    // different handle derives a different KEK and cannot open the door. This is
    // what stops one user's password opening another's pre-auth door blob.
    const created = await createAccount(V.username, PASSWORD);

    await expect(
      unlockAccount('someone_else', PASSWORD, created.passwordDoor),
    ).rejects.toBeInstanceOf(WrongPasswordError);
  });
});

describe('unlockAccount', () => {
  it('recovers the SAME encryption key, so an existing library still decrypts', async () => {
    const created = await createAccount(V.username, PASSWORD);
    const unlocked = await unlockAccount(V.username, PASSWORD, created.passwordDoor);

    expect(unlocked.ed25519PublicKey).toBe(created.ed25519PublicKey);
    expect(bytesToHex(unlocked.encryptionKey)).toBe(bytesToHex(created.encryptionKey));
  });

  it('reports a TAMPERED door as a wrong password, not as a raw crypto error', async () => {
    // Deliberately indistinguishable (see derive.ts): the UI has one message for
    // both, and a leaked native error string would tell an attacker which of the
    // two they hit. Only the decrypt throw maps — a KDF failure must surface raw.
    const created = await createAccount(V.username, PASSWORD);
    created.passwordDoor.wrappedDek[0] ^= 0x01;

    await expect(unlockAccount(V.username, PASSWORD, created.passwordDoor)).rejects.toBeInstanceOf(
      WrongPasswordError,
    );
  });

  it('refuses a RECOVERY door presented as a password door', async () => {
    // What a swapped `account_keys` row must produce. Two independent things
    // stand in the way and either alone is enough here — the recovery KEK is not
    // the password KEK, and dekWrapAad binds each blob to its doorType — so this
    // pins the OUTCOME, not the mechanism. The AAD's own contribution is pinned
    // at the primitive, in aes.spec.ts's AAD binding.
    const created = await createAccount(V.username, PASSWORD, { recoveryCode: V.recovery.code });
    const recoveryDoor = created.recoveryDoor;
    if (!recoveryDoor) throw new Error('expected a recovery door');

    await expect(unlockAccount(V.username, PASSWORD, recoveryDoor)).rejects.toBeInstanceOf(
      WrongPasswordError,
    );
  });
});

describe('unlockAccountWithRecovery', () => {
  it('accepts a freshly GENERATED code in its displayed, grouped form', async () => {
    // generateRecoveryCode returns "A1B2C-D3E4F-…" and that is the string the
    // user is shown and types back. normalizeRecoveryCode has to strip the
    // grouping on both the wrap and the unwrap side — the contract vector only
    // ever exercises an already-normalized code.
    const code = generateRecoveryCode();
    expect(code).toContain('-'); // guard: the generator really groups

    const created = await createAccount(V.username, PASSWORD, { recoveryCode: code });
    const recoveryDoor = created.recoveryDoor;
    if (!recoveryDoor) throw new Error('expected a recovery door');

    const viaRecovery = await unlockAccountWithRecovery(code, recoveryDoor);
    expect(viaRecovery.ed25519PublicKey).toBe(created.ed25519PublicKey);

    // …and typed back without the cosmetic grouping, or in lower case.
    const retyped = await unlockAccountWithRecovery(
      code.replace(/-/g, '').toLowerCase(),
      recoveryDoor,
    );
    expect(retyped.ed25519PublicKey).toBe(created.ed25519PublicKey);
  });

  it('opens the same encryption key as the password door', async () => {
    const created = await createAccount(V.username, PASSWORD, { recoveryCode: V.recovery.code });
    const recoveryDoor = created.recoveryDoor;
    if (!recoveryDoor) throw new Error('expected a recovery door');

    const viaRecovery = await unlockAccountWithRecovery(V.recovery.code, recoveryDoor);
    expect(bytesToHex(viaRecovery.encryptionKey)).toBe(bytesToHex(created.encryptionKey));
  });
});

describe('changePasswordDoor', () => {
  it('replaces the door: the new password opens it, the old one no longer does', async () => {
    const created = await createAccount(V.username, PASSWORD);

    const { passwordDoor } = await changePasswordDoor(V.username, NEW_PASSWORD, {
      kind: 'password',
      username: V.username,
      password: PASSWORD,
      door: created.passwordDoor,
    });

    const unlocked = await unlockAccount(V.username, NEW_PASSWORD, passwordDoor);
    expect(unlocked.ed25519PublicKey).toBe(created.ed25519PublicKey);
    await expect(unlockAccount(V.username, PASSWORD, passwordDoor)).rejects.toBeInstanceOf(
      WrongPasswordError,
    );
  });

  it('is TIER-1 — the DEK is unchanged, so the library and the live session survive', async () => {
    // The returned `account` exists so the caller can sign the change-password
    // proof without re-opening the DEK; it has to be the SAME credential, with
    // the same encryptionKey that every already-synced blob was written under.
    const created = await createAccount(V.username, PASSWORD);

    const { account } = await changePasswordDoor(V.username, NEW_PASSWORD, {
      kind: 'password',
      username: V.username,
      password: PASSWORD,
      door: created.passwordDoor,
    });

    expect(account.ed25519PublicKey).toBe(created.ed25519PublicKey);
    expect(bytesToHex(account.encryptionKey)).toBe(bytesToHex(created.encryptionKey));
  });

  it('leaves the RECOVERY door working (only the password row is rewritten)', async () => {
    const created = await createAccount(V.username, PASSWORD, { recoveryCode: V.recovery.code });
    const recoveryDoor = created.recoveryDoor;
    if (!recoveryDoor) throw new Error('expected a recovery door');

    await changePasswordDoor(V.username, NEW_PASSWORD, {
      kind: 'password',
      username: V.username,
      password: PASSWORD,
      door: created.passwordDoor,
    });

    const viaRecovery = await unlockAccountWithRecovery(V.recovery.code, recoveryDoor);
    expect(viaRecovery.ed25519PublicKey).toBe(created.ed25519PublicKey);
  });

  it('accepts a RECOVERY opener — the forgot-password path sets a new password', async () => {
    const created = await createAccount(V.username, PASSWORD, { recoveryCode: V.recovery.code });
    const recoveryDoor = created.recoveryDoor;
    if (!recoveryDoor) throw new Error('expected a recovery door');

    const { passwordDoor, account } = await changePasswordDoor(V.username, NEW_PASSWORD, {
      kind: 'recovery',
      recoveryCode: V.recovery.code,
      door: recoveryDoor,
    });

    expect(account.ed25519PublicKey).toBe(created.ed25519PublicKey);
    await expect(unlockAccount(V.username, NEW_PASSWORD, passwordDoor)).resolves.toEqual(
      expect.objectContaining({ ed25519PublicKey: created.ed25519PublicKey }),
    );
  });

  it('refuses to rotate a door the opener cannot open', async () => {
    // The rotation IS the authorization: without this, holding someone's fetched
    // door bytes would be enough to mint a door only you can open. The DEK is
    // never recovered, so nothing is re-wrapped.
    const created = await createAccount(V.username, PASSWORD);

    await expect(
      changePasswordDoor(V.username, NEW_PASSWORD, {
        kind: 'password',
        username: V.username,
        password: 'not the password',
        door: created.passwordDoor,
      }),
    ).rejects.toBeInstanceOf(WrongPasswordError);
  });
});

describe('regenerateRecoveryDoor', () => {
  it('adds a recovery door to an account created without one', async () => {
    // Recovery is skippable at signup, so "generate" and "regenerate" are the
    // same call — the first use has no existing recovery door to prove.
    const created = await createAccount(V.username, PASSWORD);
    expect(created.recoveryDoor).toBeUndefined();

    const code = generateRecoveryCode();
    const { recoveryDoor, account } = await regenerateRecoveryDoor(code, {
      kind: 'password',
      username: V.username,
      password: PASSWORD,
      door: created.passwordDoor,
    });

    expect(account.ed25519PublicKey).toBe(created.ed25519PublicKey);
    expect(recoveryDoor.doorType).toBe(DOOR_RECOVERY);
    await expect(unlockAccountWithRecovery(code, recoveryDoor)).resolves.toEqual(
      expect.objectContaining({ ed25519PublicKey: created.ed25519PublicKey }),
    );
  });

  it('accepts the OLD recovery code as the opener (rotating from the code itself)', async () => {
    const created = await createAccount(V.username, PASSWORD, { recoveryCode: V.recovery.code });
    const oldDoor = created.recoveryDoor;
    if (!oldDoor) throw new Error('expected a recovery door');

    const newCode = generateRecoveryCode();
    const { recoveryDoor } = await regenerateRecoveryDoor(newCode, {
      kind: 'recovery',
      recoveryCode: V.recovery.code,
      door: oldDoor,
    });

    await expect(unlockAccountWithRecovery(newCode, recoveryDoor)).resolves.toEqual(
      expect.objectContaining({ ed25519PublicKey: created.ed25519PublicKey }),
    );
    await expect(unlockAccountWithRecovery(V.recovery.code, recoveryDoor)).rejects.toBeInstanceOf(
      WrongRecoveryCodeError,
    );
  });

  it('leaves the PASSWORD door working (only the recovery row is rewritten)', async () => {
    const created = await createAccount(V.username, PASSWORD, { recoveryCode: V.recovery.code });

    await regenerateRecoveryDoor(generateRecoveryCode(), {
      kind: 'password',
      username: V.username,
      password: PASSWORD,
      door: created.passwordDoor,
    });

    const unlocked = await unlockAccount(V.username, PASSWORD, created.passwordDoor);
    expect(unlocked.ed25519PublicKey).toBe(created.ed25519PublicKey);
  });

  it('refuses to rotate a door the opener cannot open', async () => {
    const created = await createAccount(V.username, PASSWORD, { recoveryCode: V.recovery.code });
    const oldDoor = created.recoveryDoor;
    if (!oldDoor) throw new Error('expected a recovery door');

    await expect(
      regenerateRecoveryDoor(generateRecoveryCode(), {
        kind: 'recovery',
        recoveryCode: '00000000000000000000000000000000',
        door: oldDoor,
      }),
    ).rejects.toBeInstanceOf(WrongRecoveryCodeError);
  });
});
