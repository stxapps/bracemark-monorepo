import type { z } from 'zod';

import {
  type AuthProofRequest,
  type AuthProofV2Request,
  createAccountPayloadSchema,
  createAccountPayloadV2Schema,
  hexToBytes,
  utf8,
} from '@stxapps/shared';

import { HttpError } from './errors';
import { verifyMlDsa87 } from './mldsa';

// Proof-of-possession for the auth flows. A client proves it holds the private
// key for the `publicKey` it presents by signing a JSON payload; we verify that
// signature over the EXACT bytes received, then check the payload is fresh and
// for the expected action. See "the load-bearing sign-in check" in
// docs/account.md.
//
// Ed25519 via Web Crypto — a global in the Workers runtime (no Node, no @noble
// dependency on the server), interoperable with the client's @noble/ed25519
// signatures (both are PureEdDSA over the raw message).

// How far the signed timestamp may drift from server time, each way. Bounds replay
// of a captured payload without demanding tight client-clock accuracy.
const TIMESTAMP_WINDOW_MS = 5 * 60 * 1000;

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

// Validate + authenticate a signed auth payload. Returns the typed payload, or
// throws an HttpError (400/401) the global handler renders. The schema must yield a
// `publicKey` (verified against) and a `timestamp` (freshness-checked); the schema
// also enforces `action` (a z.literal), which binds the signature to one operation
// so a create-account proof can't be replayed as a sign-in.
export async function verifyAuthProof<T extends { publicKey: string; timestamp: number }>(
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
  | { v: 1; publicKey: string }
  | {
      v: 2;
      payload: string;
      signatures: AuthProofV2Request['signatures'];
      /** The ML-DSA key the client asks to register, hex. */
      mlDsa87Key?: string;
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
    const proof = await verifyAuthProof(request.payload, request.signature, v1);
    return { proof, credential: { v: 1, publicKey: proof.publicKey } };
  }
  const proof = parsePayload(request.payload, v2);
  assertFresh(proof.timestamp);
  return {
    proof,
    credential: {
      v: 2,
      payload: request.payload,
      signatures: request.signatures,
      mlDsa87Key: proof.keys?.mlDsa87,
    },
  };
}

// Create-account is the one flow with no stored key to check against, so the proof
// carries its own, and shows possession of each by signing with it. In v2 that is both:
// storing an ML-DSA key nobody proved they hold would lock the account to it.
export async function readCreateAccountProof(request: AuthProofRequest) {
  if (!('signatures' in request)) {
    const proof = await verifyAuthProof(
      request.payload,
      request.signature,
      createAccountPayloadSchema,
    );
    return { proof, publicKey: proof.publicKey, mlDsa87Key: undefined };
  }
  const { payload, signatures } = request;
  const proof = parsePayload(payload, createAccountPayloadV2Schema);
  const mlDsa87Key = hexToBytes(proof.keys.mlDsa87);
  if (
    !(await verifyEd25519(proof.keys.ed25519, payload, signatures.ed25519)) ||
    !verifyMlDsa87(mlDsa87Key, payload, signatures.mlDsa87)
  ) {
    throw new HttpError(401, 'invalid_signature', 'Signature does not match the public key');
  }
  assertFresh(proof.timestamp);
  return { proof, publicKey: proof.keys.ed25519, mlDsa87Key };
}
