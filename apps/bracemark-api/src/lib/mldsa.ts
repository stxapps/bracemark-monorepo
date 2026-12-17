import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';

import { AUTH_PROOF_V2_CONTEXT, hexToBytes, utf8 } from '@stxapps/shared';

// Verifies the post-quantum half of a v2 proof (docs/account.md, _the hybrid proof_).
// @noble because Web Crypto in Workers has no ML-DSA; pinned exactly, like the web
// clients' copy (docs/cryptography.md, _the sign-in key_).
//
// The clients' randomized signatures and this check agree on the context string, so a
// signature the same key made for anything else is not a proof.
const CONTEXT = utf8(AUTH_PROOF_V2_CONTEXT);

export function verifyMlDsa87(
  publicKey: Uint8Array,
  message: string,
  signatureHex: string,
): boolean {
  return ml_dsa87.verify(hexToBytes(signatureHex), utf8(message), publicKey, { context: CONTEXT });
}
