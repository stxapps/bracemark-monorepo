#!/usr/bin/env node
// Do the web's and the phones' ML-DSA-87 libraries still derive the SAME key from the
// same seed? Run it at every bump of `@noble/post-quantum` or
// `react-native-quick-crypto` (docs/dependency-upgrades.md):
//
//   node tools/scripts/check-mldsa-keys.mjs [seconds]
//
// The sign-in key is derived from the account's DEK and never stored, so a library
// that turned one seed into another key would lock that account out for good
// (docs/account.md, _the hybrid proof_). The golden vectors hold ONE seed, and this
// kind of bug does not hit every seed: noble's own source (ml-dsa.js, above
// `power2RoundInto`) describes a rounding step that, done slightly wrong, gives a wrong
// public key for "roughly one seed in 10^4 to 10^5". One vector almost surely misses
// that, so this compares many random seeds.
//
// The other side is Node's OpenSSL, standing in for the OpenSSL that quick-crypto
// bundles: the same code base, not the same build. The phone's own copy meets the one
// vector on the /contract-vectors screen.
//
// Half the cores, and ~90 seconds by default. It prints how rare a bug that run could
// still have missed, and fails if any key differs or the run was too short to mean
// anything. It reads no file and opens no connection.

import { randomBytes, webcrypto } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';

// Enough to see a one-in-10^5 bug 95 times in 100.
const MIN_SEEDS = 300_000;

// The three calls packages/expo-crypto/src/lib/mldsa.ts makes.
async function opensslPublicKey(seed) {
  const { subtle } = webcrypto;
  const name = 'ML-DSA-87';
  const secret = await subtle.importKey('raw-seed', seed, { name }, false, ['sign']);
  const publicKey = await subtle.getPublicKey(secret, ['verify']);
  return new Uint8Array(await subtle.exportKey('raw-public', publicKey));
}

async function compareUntil(deadline) {
  let seeds = 0;
  const mismatches = [];
  while (Date.now() < deadline) {
    const seed = new Uint8Array(randomBytes(32));
    const web = ml_dsa87.keygen(seed).publicKey;
    if (Buffer.compare(web, await opensslPublicKey(seed)) !== 0) {
      mismatches.push(Buffer.from(seed).toString('hex'));
    }
    seeds += 1;
  }
  return { seeds, mismatches };
}

if (!isMainThread) {
  parentPort.postMessage(await compareUntil(workerData.deadline));
} else {
  const seconds = Number(process.argv[2] ?? 90);
  if (!(seconds > 0)) {
    console.error('usage: node tools/scripts/check-mldsa-keys.mjs [seconds]');
    process.exit(2);
  }
  const threads = Math.max(1, Math.floor(availableParallelism() / 2));
  const deadline = Date.now() + seconds * 1000;
  const results = await Promise.all(
    Array.from(
      { length: threads },
      () =>
        new Promise((resolve, reject) => {
          const worker = new Worker(new URL(import.meta.url), { workerData: { deadline } });
          worker.once('message', resolve);
          worker.once('error', reject);
        }),
    ),
  );
  const seeds = results.reduce((n, r) => n + r.seeds, 0);
  const mismatches = results.flatMap((r) => r.mismatches);
  console.log(`${seeds} seeds, ${mismatches.length} different keys`);
  if (mismatches.length > 0) {
    // Random seeds made for this run, so nobody's key.
    console.error(`first: ${mismatches.slice(0, 3).join(' ')}`);
    console.error('DO NOT SHIP: these accounts could sign in on one platform and not the other.');
    process.exit(1);
  }
  // Nothing seen in n tries: 95% sure the rate is under 3 in n.
  console.log(`A bug hitting more than 1 seed in ${Math.floor(seeds / 3)} would have shown (95%).`);
  if (seeds < MIN_SEEDS) {
    console.error(`Too few to trust: run it longer, for at least ${MIN_SEEDS} seeds.`);
    process.exit(1);
  }
}
