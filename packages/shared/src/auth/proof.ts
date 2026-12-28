import { type ApiClient, apiErrorCode } from '../api/client';
import type { ApiEndpoint } from '../api/endpoint';
import { AUTH_PROOF_V2, AUTH_PROOF_V2_ALGS } from '../crypto/params';
import type { z } from '../zod';
import {
  AUTH_PROOF_ERROR,
  type authProofRequestSchema,
  type AuthProofV2Request,
  type ChangePasswordPayloadV2,
  type CreateAccountPayloadV2,
  type DeleteAccountPayloadV2,
  type PutRecoveryDoorPayloadV2,
  rotateKeysEndpoint,
  type RotateKeysPayload,
  type RotateKeysRequest,
  type RotateKeysResponse,
  type SignInPayloadV2,
} from './endpoints';

// The client half of the hybrid proof (docs/account.md, _the hybrid proof_): the one
// place a payload is built, signed and sent, for every flow and both platforms. Here
// rather than in each hook because what it must get right is silent when wrong: the
// signatures cover the exact string sent, and the api's "send your ML-DSA key" is
// answered rather than shown to the user as a failure.

// What a platform's crypto package hands back for an opened account (`Account`,
// web-crypto and expo-crypto lib/derive.ts). Structural, so this stays agnostic.
export interface ProofSigner {
  /** Ed25519, hex. */
  ed25519PublicKey: string;
  /** ML-DSA-87, hex. */
  mlDsa87PublicKey: () => Promise<string>;
  /** Both signatures over the payload's exact UTF-8 bytes. */
  signProof: (payload: string) => Promise<AuthProofV2Request['signatures']>;
}

type Filled = 'v' | 'algs' | 'timestamp' | 'keys';

async function signProof(
  signer: ProofSigner,
  fields: Record<string, unknown>,
): Promise<AuthProofV2Request> {
  // Stringified once: what is signed is what is sent, and the server verifies these bytes.
  const payload = JSON.stringify({
    v: AUTH_PROOF_V2,
    algs: AUTH_PROOF_V2_ALGS,
    ...fields,
    timestamp: Date.now(),
  });
  return { payload, signatures: await signer.signProof(payload) };
}

/** A create-account proof. The one flow with no stored keys, so it always carries both. */
export async function signCreateAccountProof(
  signer: ProofSigner,
  fields: Omit<CreateAccountPayloadV2, Filled>,
): Promise<AuthProofV2Request> {
  const keys = { ed25519: signer.ed25519PublicKey, mlDsa87: await signer.mlDsa87PublicKey() };
  return signProof(signer, { ...fields, keys });
}

export type ExistingAccountProofFields =
  | Omit<SignInPayloadV2, Filled>
  | Omit<DeleteAccountPayloadV2, Filled>
  | Omit<ChangePasswordPayloadV2, Filled>
  | Omit<PutRecoveryDoorPayloadV2, Filled>;

/**
 * Sign and send a proof for an account that exists. An account from before v2 has no
 * ML-DSA key stored, which only the api knows: it answers `mldsa_key_required` once, and
 * the proof goes again with the key in it. A fresh proof, not the old one with a field
 * added, since the key has to be inside what both signatures cover.
 */
export async function callWithProof<TPath extends string, TResponse extends z.ZodType>(
  api: ApiClient,
  endpoint: ApiEndpoint<'POST', TPath, typeof authProofRequestSchema, TResponse>,
  signer: ProofSigner,
  fields: ExistingAccountProofFields,
): Promise<z.infer<TResponse>> {
  try {
    return await api.call(endpoint, await signProof(signer, fields));
  } catch (err) {
    if (apiErrorCode(err) !== AUTH_PROOF_ERROR.mlDsaKeyRequired) throw err;
  }
  // Still v2: the same proof, now also registering the ML-DSA key.
  const keys = { mlDsa87: await signer.mlDsa87PublicKey() };
  return api.call(endpoint, await signProof(signer, { ...fields, keys }));
}

/**
 * Sign and send a key rotation: one payload, signed by the keys the account has now and by
 * the ones it is getting. Answers `mldsa_key_required` like callWithProof.
 */
export async function callRotateKeys(
  api: ApiClient,
  current: ProofSigner,
  next: ProofSigner,
  fields: Omit<RotateKeysPayload, Filled | 'newKeys'>,
): Promise<RotateKeysResponse> {
  const newKeys = { ed25519: next.ed25519PublicKey, mlDsa87: await next.mlDsa87PublicKey() };
  const request = async (extra: object = {}): Promise<RotateKeysRequest> => {
    const signed = await signProof(current, { ...fields, newKeys, ...extra });
    return { ...signed, newSignatures: await next.signProof(signed.payload) };
  };
  try {
    return await api.call(rotateKeysEndpoint, await request());
  } catch (err) {
    if (apiErrorCode(err) !== AUTH_PROOF_ERROR.mlDsaKeyRequired) throw err;
  }
  return api.call(
    rotateKeysEndpoint,
    await request({ keys: { mlDsa87: await current.mlDsa87PublicKey() } }),
  );
}
