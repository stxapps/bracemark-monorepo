import { env } from 'cloudflare:workers';

import { type UserDataDO, userDataStub } from '../src/do/user-data';
import { type DataId, dataIdOf } from '../src/lib/data-id';

// Shorthands for specs that seed or read an account's storage directly.

// The storage of an account that has never rotated its keys, or of the epoch given.
export const at = (userId: string, epoch = 0): DataId => dataIdOf(userId, epoch);

// A call's answer when the epoch is open, which is what every spec but the rotation
// ones means: the refusal is left out of the type, so an epoch that wasn't open shows
// up as missing fields rather than as a branch in each spec.
type Open<T> = {
  [K in keyof T as K extends `_${string}` ? never : K]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Exclude<Awaited<R>, { refused: unknown }>>
    : never;
};
type OpenUserData = Open<
  Pick<
    UserDataDO,
    'listOps' | 'commitOps' | 'usage' | 'putGate' | 'refundPuts' | 'wipeAll' | 'clearTransferBudget'
  >
> &
  DurableObjectStub<UserDataDO>;

export const openUserData = (userId: string, epoch = 0): OpenUserData =>
  userDataStub(env, at(userId, epoch)) as unknown as OpenUserData;
