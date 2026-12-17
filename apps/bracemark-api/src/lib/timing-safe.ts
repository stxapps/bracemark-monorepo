// Constant-time compare of two hex strings. Both sides are fixed-length hex (an
// HMAC, a 32-byte public key), so a length mismatch short-circuits and leaks only
// the length, which the format makes public anyway.
//
// Used where the stored side must not leak through timing: a webhook's expected
// HMAC (lib/paddle.ts), and the stored sign-in public key, which is public-key
// material but treated as sensitive — it is the input to breaking Ed25519, so
// nothing should hand it out, not even a byte at a time
// (docs/cryptography.md, _harvest now, decrypt later_).
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
