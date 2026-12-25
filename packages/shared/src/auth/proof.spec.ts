import { type ApiClient, ApiError } from '../api/client';
import {
  createAccountPayloadV2Schema,
  signInEndpoint,
  signInPayloadSchema,
  signInPayloadV2Schema,
} from './endpoints';
import { callWithProof, type ProofSigner, signCreateAccountProof } from './proof';

// The client half of the hybrid proof. The api's own refusals are its spec's
// (bracemark-api routes/auth-v2.spec.ts); here is what a client could get wrong without
// any of them noticing: signing other bytes than it sends, sending a key nobody asked
// for, and turning the api's one question into an error the user sees.

const PQ = 'cd'.repeat(2592);
const signed: string[] = [];
const signer: ProofSigner = {
  ed25519PublicKey: 'ab'.repeat(32),
  mlDsa87PublicKey: jest.fn(() => Promise.resolve(PQ)),
  signProof: (payload) => {
    signed.push(payload);
    return Promise.resolve({ ed25519: 'ed', mlDsa87: 'pq' });
  },
};
const KEY_REQUIRED = new ApiError(409, '{"error":"mldsa_key_required"}');
const signIn = { action: 'sign-in', username: 'alice' } as const;

function apiAnswering(...answers: unknown[]) {
  const sent: { payload: string; signatures: unknown }[] = [];
  const call = jest.fn((_endpoint: unknown, input: never) => {
    sent.push(input);
    const answer = answers.shift();
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  });
  return { api: { call } as unknown as ApiClient, sent };
}

beforeEach(() => {
  signed.length = 0;
  jest.mocked(signer.mlDsa87PublicKey).mockClear();
});

it('sends the exact string it signed, with no public key in it', async () => {
  const { api, sent } = apiAnswering({ token: 't' });
  await expect(callWithProof(api, signInEndpoint, signer, signIn)).resolves.toEqual({ token: 't' });
  expect(sent.map((s) => s.payload)).toEqual(signed);
  expect(sent[0].signatures).toEqual({ ed25519: 'ed', mlDsa87: 'pq' });

  const payload: unknown = JSON.parse(sent[0].payload);
  expect(signInPayloadV2Schema.parse(payload)).toEqual(payload);
  expect(signInPayloadSchema.safeParse(payload).success).toBe(false);
  expect(sent[0].payload).not.toContain(signer.ed25519PublicKey);
  expect(signer.mlDsa87PublicKey).not.toHaveBeenCalled();
});

it('answers the api’s question with a new proof that carries the key', async () => {
  const { api, sent } = apiAnswering(KEY_REQUIRED, { token: 't' });
  await expect(callWithProof(api, signInEndpoint, signer, signIn)).resolves.toEqual({ token: 't' });
  expect(sent.map((s) => s.payload)).toEqual(signed);
  const [first, second] = sent.map((s) => signInPayloadV2Schema.parse(JSON.parse(s.payload)));
  expect(first.keys).toBeUndefined();
  expect(second.keys).toEqual({ mlDsa87: PQ });
});

it('asks once: a second refusal is the caller’s to report', async () => {
  const { api, sent } = apiAnswering(KEY_REQUIRED, KEY_REQUIRED, { token: 't' });
  await expect(callWithProof(api, signInEndpoint, signer, signIn)).rejects.toBe(KEY_REQUIRED);
  expect(sent).toHaveLength(2);
});

it.each([
  ['another 409', new ApiError(409, '{"error":"subscription_active"}')],
  ['a 401', new ApiError(401, '{"error":"invalid_credentials"}')],
  ['a dropped connection', new TypeError('Failed to fetch')],
])('passes %s on, and sends no key', async (_, err) => {
  const { api, sent } = apiAnswering(err, { token: 't' });
  await expect(callWithProof(api, signInEndpoint, signer, signIn)).rejects.toBe(err);
  expect(sent).toHaveLength(1);
});

it('carries both keys when it creates an account', async () => {
  const door = { wrappedDek: 'cd'.repeat(48), iv: 'ef'.repeat(12) };
  const fields = { action: 'create-account', username: 'alice', passwordDoor: door } as const;
  const { payload } = await signCreateAccountProof(signer, fields);
  expect(signed).toEqual([payload]);
  expect(createAccountPayloadV2Schema.parse(JSON.parse(payload))).toMatchObject({
    ...fields,
    keys: { ed25519: signer.ed25519PublicKey, mlDsa87: PQ },
  });
});
