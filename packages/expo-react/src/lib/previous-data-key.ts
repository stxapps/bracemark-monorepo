import type { Account } from '@stxapps/expo-crypto';
import { hexToBytes, type SignInResponse } from '@stxapps/shared';

import type { SessionMove } from '../data/session-store';

// Signing in while the account's files are being copied to new keys: open the old data key
// now, because the DEK that opens it is held only during the sign-in (docs/cryptography.md,
// _rotating the DEK_). `started` is false: this device was only signed in, and asks before
// it copies anything.
//
// One that doesn't open must not fail a sign-in that worked. The device is then one without
// the key, and Continue asks for the password.
export async function previousDataKeyFrom(
  account: Pick<Account, 'openPreviousDataKey'>,
  { previousDataKey }: Pick<SignInResponse, 'previousDataKey'>,
): Promise<SessionMove | undefined> {
  if (!previousDataKey) return undefined;
  try {
    const opened = await account.openPreviousDataKey({
      wrappedKey: hexToBytes(previousDataKey.wrappedKey),
      iv: hexToBytes(previousDataKey.iv),
    });
    return { previousDataKey: opened, started: false };
  } catch {
    return undefined;
  }
}
