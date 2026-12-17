import { subtle } from 'react-native-quick-crypto';

import { AUTH_PROOF_V2_CONTEXT, utf8 } from '@stxapps/shared';

// The post-quantum half of the hybrid sign-in proof (docs/account.md, _the
// hybrid proof_), on native. web-crypto's mldsa.ts is its sibling, over
// @noble/post-quantum; the contract vectors hold both to one public key per
// seed, and the /contract-vectors screen holds the real library to them on a
// device.
//
// quick-crypto's OpenSSL and not noble: the same keys, an order of magnitude
// faster under Hermes, and off the JS thread (docs/cryptography.md, _the
// sign-in key_).

const ALGORITHM = 'ML-DSA-87';

export interface MlDsa87Key {
  /** FIPS 204 encoding, MLDSA87_PUBLIC_KEY_BYTES long. */
  publicKey: Uint8Array;
  /** Signs a v2 proof payload, over its exact UTF-8 bytes. */
  sign: (payload: string) => Promise<Uint8Array>;
}

// `seed` is HKDF(DEK, info=HKDF_INFO_MLDSA87_SEED). The private key stays in the
// closure, non-extractable. OpenSSL signs in the randomized form.
export async function mlDsa87FromSeed(seed: Uint8Array): Promise<MlDsa87Key> {
  const privateKey = await subtle.importKey('raw-seed', seed, { name: ALGORITHM }, false, ['sign']);
  const publicKey = await subtle.getPublicKey(privateKey, ['verify']);
  const algorithm = { name: ALGORITHM, context: utf8(AUTH_PROOF_V2_CONTEXT) } as const;
  return {
    publicKey: new Uint8Array((await subtle.exportKey('raw-public', publicKey)) as ArrayBuffer),
    sign: async (payload) =>
      new Uint8Array(await subtle.sign(algorithm, privateKey, utf8(payload))),
  };
}
