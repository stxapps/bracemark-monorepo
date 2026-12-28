import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import type { z } from 'zod';

import {
  AUTH_PROOF_V2_CONTEXT,
  type AuthProofRequest,
  type AuthProofV2Request,
  createAccountPayloadSchema,
  createAccountPayloadV2Schema,
  hexToBytes,
  type RotateKeysPayload,
  rotateKeysPayloadSchema,
  type RotateKeysRequest,
  utf8,
} from '@stxapps/shared';

import { HttpError } from './errors';

// Proof-of-possession for the auth flows. A client proves it holds the account's
// private keys by signing a JSON payload, which is always verified over the EXACT
// bytes received, and must be fresh and for the expected action. Which key verifies it
// depends on the version:
//
// - v1: one Ed25519 signature, verified here against the `publicKey` the payload
//   presents. services/credential.ts then compares that key with the stored one.
// - v2: an Ed25519 and an ML-DSA-87 signature. For an existing account this file only
//   reads the proof, and services/credential.ts verifies it against the stored keys.
//   Create-account has none stored, so its proof carries both and is verified here.
//
// See "the load-bearing sign-in check" and _the hybrid proof_ in docs/account.md.

// How far the signed timestamp may drift from server time, each way. Bounds replay
// of a captured payload without demanding tight client-clock accuracy.
const TIMESTAMP_WINDOW_MS = 5 * 60 * 1000;

// Ed25519 via Web Crypto — a global in the Workers runtime, so this half needs no
// library — interoperable with the client's @noble/ed25519 signatures (both are
// PureEdDSA over the raw message).
export async function verifyEd25519(
  publicKeyHex: string,
  message: string,
  signatureHex: string,
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'raw',
    hexToBytes(publicKeyHex),
    { name: 'Ed25519' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify('Ed25519', key, hexToBytes(signatureHex), utf8(message));
}

// The post-quantum half of a v2 proof (docs/account.md, _the hybrid proof_). @noble
// because Web Crypto in Workers has no ML-DSA; pinned exactly, like the web clients'
// copy (docs/cryptography.md, _the sign-in key_).
//
// The clients' randomized signatures and this check agree on the context string, so a
// signature the same key made for anything else is not a proof.
const ML_DSA_CONTEXT = utf8(AUTH_PROOF_V2_CONTEXT);

export function verifyMlDsa87(
  publicKey: Uint8Array,
  message: string,
  signatureHex: string,
): boolean {
  return ml_dsa87.verify(hexToBytes(signatureHex), utf8(message), publicKey, {
    context: ML_DSA_CONTEXT,
  });
}

// Validate + authenticate a v1 proof: one Ed25519 signature, checked against the
// `publicKey` the payload itself presents. Returns the typed payload, or throws an
// HttpError (400/401) the global handler renders. The schema must yield that
// `publicKey` and a `timestamp` (freshness-checked); it also enforces `action` (a
// z.literal), which binds the signature to one operation so a create-account proof
// can't be replayed as a sign-in.
//
// There is no V2 twin: for an existing account, a v2 proof can only be checked against
// the stored keys, which is services/credential.ts's job.
export async function verifyAuthProofV1<T extends { publicKey: string; timestamp: number }>(
  rawPayload: string,
  signatureHex: string,
  schema: z.ZodType<T>,
): Promise<T> {
  const payload = parsePayload(rawPayload, schema);

  // Verify over the RAW string the client signed — not a re-serialization of the
  // parsed object, whose key order could differ and fail verification.
  const valid = await verifyEd25519(payload.publicKey, rawPayload, signatureHex);
  if (!valid) {
    throw new HttpError(401, 'invalid_signature', 'Signature does not match the public key');
  }

  assertFresh(payload.timestamp);
  return payload;
}

function parsePayload<T>(rawPayload: string, schema: z.ZodType<T>): T {
  let json: unknown;
  try {
    json = JSON.parse(rawPayload);
  } catch {
    throw new HttpError(400, 'invalid_payload', 'Payload is not valid JSON');
  }

  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new HttpError(400, 'invalid_payload', 'Payload failed contract validation');
  }
  return parsed.data;
}

function assertFresh(timestamp: number): void {
  if (Math.abs(Date.now() - timestamp) > TIMESTAMP_WINDOW_MS) {
    throw new HttpError(401, 'stale_request', 'Request timestamp is outside the allowed window');
  }
}

// What a proof leaves for services/credential.ts to check against the STORED keys.
//
// v1: the signature is already known good, but only for the key the proof itself
// presented, so that key must still be compared with the stored one.
// v2: nothing is verified yet. The proof carries no key to verify with, which is the
// point: the stored keys are the only ones it can be checked against.
export type ProofCredential =
  | { v: 1; ed25519PublicKey: string }
  | {
      v: 2;
      payload: string;
      signatures: AuthProofV2Request['signatures'];
      /** The ML-DSA key the client asks to register, hex. */
      mlDsa87PublicKey?: string;
    };

// Read a signed proof of either version, for every flow whose account already exists.
// The envelope alone says which it is: `signatures` is v2. ⚠ The result is NOT an
// authenticated proof until checkCredential has passed.
export async function readAuthProof<
  V1 extends { publicKey: string; timestamp: number },
  V2 extends { timestamp: number; keys?: { mlDsa87: string } },
>(
  request: AuthProofRequest,
  v1: z.ZodType<V1>,
  v2: z.ZodType<V2>,
): Promise<{ proof: V1 | V2; credential: ProofCredential }> {
  if (!('signatures' in request)) {
    const proof = await verifyAuthProofV1(request.payload, request.signature, v1);
    return { proof, credential: { v: 1, ed25519PublicKey: proof.publicKey } };
  }
  const proof = parsePayload(request.payload, v2);
  assertFresh(proof.timestamp);
  return {
    proof,
    credential: {
      v: 2,
      payload: request.payload,
      signatures: request.signatures,
      mlDsa87PublicKey: proof.keys?.mlDsa87,
    },
  };
}

// Create-account is the one flow with no stored key to check against, so the proof
// carries its own, and shows possession of each by signing with it. In v2 that is both:
// storing an ML-DSA key nobody proved they hold would lock the account to it.
export async function readCreateAccountProof(request: AuthProofRequest) {
  if (!('signatures' in request)) {
    const proof = await verifyAuthProofV1(
      request.payload,
      request.signature,
      createAccountPayloadSchema,
    );
    return { proof, ed25519PublicKey: proof.publicKey, mlDsa87PublicKey: undefined };
  }
  const { payload, signatures } = request;
  const proof = parsePayload(payload, createAccountPayloadV2Schema);
  const mlDsa87PublicKey = hexToBytes(proof.keys.mlDsa87);
  if (
    !(await verifyEd25519(proof.keys.ed25519, payload, signatures.ed25519)) ||
    !verifyMlDsa87(mlDsa87PublicKey, payload, signatures.mlDsa87)
  ) {
    throw new HttpError(401, 'invalid_signature', 'Signature does not match the public key');
  }
  assertFresh(proof.timestamp);
  return { proof, ed25519PublicKey: proof.keys.ed25519, mlDsa87PublicKey };
}

// A key rotation's payload, signed by two sets of keys. The current ones are checked
// against the stored keys by services/credential.ts, like any proof. The new ones are
// checked here, against the keys the payload presents: storing keys nobody proved they
// hold would lock the account to them.
export async function readRotateKeysProof(
  request: RotateKeysRequest,
): Promise<{ proof: RotateKeysPayload; credential: ProofCredential }> {
  const { payload, signatures, newSignatures } = request;
  const proof = parsePayload(payload, rotateKeysPayloadSchema);
  assertFresh(proof.timestamp);
  const { ed25519, mlDsa87 } = proof.newKeys;
  if (
    !(await verifyEd25519(ed25519, payload, newSignatures.ed25519)) ||
    !verifyMlDsa87(hexToBytes(mlDsa87), payload, newSignatures.mlDsa87)
  ) {
    throw new HttpError(401, 'invalid_signature', 'Signature does not match the new keys');
  }
  return {
    proof,
    credential: { v: 2, payload, signatures, mlDsa87PublicKey: proof.keys?.mlDsa87 },
  };
}
