import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';

import { AUTH_PROOF_V2_CONTEXT, utf8 } from '@stxapps/shared';

// The post-quantum half of the hybrid sign-in proof (docs/account.md, _the
// hybrid proof_), on the web. expo-crypto's mldsa.ts is its sibling, over
// OpenSSL; the contract vectors hold both to one public key per seed.
//
// ⚠ @noble/post-quantum is pinned EXACTLY in package.json. The keypair is
// derived, never stored, so a release that turned the same seed into another key
// would lock every registered account out. The vectors hold one seed, and a bug that
// spares it can still hit others, so a bump needs tools/scripts/check-mldsa-keys.mjs
// too (docs/dependency-upgrades.md, _at every ML-DSA bump_).

export interface MlDsa87Key {
  /** FIPS 204 encoding, MLDSA87_PUBLIC_KEY_BYTES long. */
  publicKey: Uint8Array;
  /** Signs a v2 proof payload, over its exact UTF-8 bytes. */
  sign: (payload: string) => Promise<Uint8Array>;
}

// `seed` is HKDF(DEK, info=HKDF_INFO_MLDSA87_SEED). The secret key stays in the
// closure, like the Ed25519 seed in derive.ts. Signing is the randomized form
// (noble's default), which FIPS 204 prefers over the deterministic one.
export async function mlDsa87FromSeed(seed: Uint8Array): Promise<MlDsa87Key> {
  const { publicKey, secretKey } = ml_dsa87.keygen(seed);
  const context = utf8(AUTH_PROOF_V2_CONTEXT);
  return {
    publicKey,
    sign: async (payload) => ml_dsa87.sign(utf8(payload), secretKey, { context }),
  };
}
