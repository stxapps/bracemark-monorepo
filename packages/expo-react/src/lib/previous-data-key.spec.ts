import { previousDataKeyFrom } from './previous-data-key';

// A sign-in in the middle of a key change is the one moment this device can open the old
// key without asking for the password again. It must never cost the sign-in itself.
const sealed = { wrappedKey: '0a0b', iv: '0c' };
const key = new Uint8Array([7]);

it('opens the old key, and leaves starting the copy to a person', async () => {
  const openPreviousDataKey = jest.fn().mockResolvedValue(key);

  await expect(
    previousDataKeyFrom({ openPreviousDataKey }, { previousDataKey: sealed }),
  ).resolves.toEqual({
    previousDataKey: key,
    started: false,
  });
  expect(openPreviousDataKey).toHaveBeenCalledWith({
    wrappedKey: new Uint8Array([10, 11]),
    iv: new Uint8Array([12]),
  });
});

it('is nothing for an account with no key change under way', async () => {
  const openPreviousDataKey = jest.fn();
  await expect(previousDataKeyFrom({ openPreviousDataKey }, {})).resolves.toBeUndefined();
  expect(openPreviousDataKey).not.toHaveBeenCalled();
});

it('is nothing, and not a failed sign-in, when the old key doesn’t open', async () => {
  const openPreviousDataKey = jest.fn().mockRejectedValue(new Error('does not open'));
  await expect(
    previousDataKeyFrom({ openPreviousDataKey }, { previousDataKey: sealed }),
  ).resolves.toBe(undefined);
});
