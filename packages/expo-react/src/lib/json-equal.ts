// Structural equality over decoded JSON: plain objects, arrays and primitives,
// the shape every synced entity has once parseBlob and zod are done with it.
// It is the `equals` the small live reads keep their previous value with
// (hooks/use-live-read.ts): lists, tags, pins and the settings blobs come back
// as fresh objects on every `items` write, because their decode is not memoized
// the way links' is, and a fresh object would re-render every consumer and
// rebuild every tree and name map derived from it.
//
// Not a general deep-equal: no Map/Set/Date/class instances, no cycles. A value
// of any other shape compares by identity, which only ever errs towards "changed",
// so the read re-renders as it did before.

export function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;

  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  if (!isPlainObject(a) || !isPlainObject(b)) return false;

  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!jsonEqual(a[key], b[key])) return false;
  }
  return true;
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}
