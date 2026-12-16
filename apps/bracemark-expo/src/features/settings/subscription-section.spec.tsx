import * as React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';

import { useEntitlements, useSync } from '@stxapps/expo-react';

import { fetchStorePlanProducts, restoreStorePurchases, storeOffersFreeTrial } from '../../lib/iap';
import { SubscriptionSection } from './subscription-section';

// The native half of bracemark-web's `subscription-section.spec.tsx`: on both
// platforms `refreshStatus` is the one handler that has to clear a notice it did
// not set, and on both a survivor contradicts the plan box it sits under.
//
// The scenario differs because the sections do. Web reaches it through the
// activation poll (a webhook that outran 15 tries). There is no poll here —
// verify's response IS the flipped plan — so the notice that goes stale is the
// restore verdict: a user who subscribed on the WEB restores on their phone,
// the store rightly holds nothing, and the "no purchases" line is still up when
// Refresh pulls the Paddle plan the account already has.
//
// The store seam is mocked whole (the same call this file's expo peers make for
// the data layer): `lib/iap` talks to expo-iap and needs a native runtime, and
// `legal-consent` reaches `lib/site`, which THROWS at module scope when
// EXPO_PUBLIC_SITE_URL is unset — as it is under jest.
jest.mock('@stxapps/expo-react', () => ({
  useEntitlements: jest.fn(),
  useSync: jest.fn(),
}));

jest.mock('../../lib/iap', () => ({
  STORE_SOURCE: 'appstore',
  fetchStorePlanProducts: jest.fn(),
  openStoreCheckout: jest.fn(),
  openStoreSubscriptionManagement: jest.fn(),
  restoreStorePurchases: jest.fn(),
  storeFailureMessage: jest.fn(() => 'Could not restore your purchases. Please try again.'),
  storeOffersFreeTrial: jest.fn(),
}));

jest.mock('../../components/legal-consent', () => ({
  LegalConsent: () => null,
}));

// The storage readout is its own query; null is what it draws on Free and while
// it loads. A test that needs it on screen assigns it. `settled` true by
// default: the read has answered. False is a read still in flight.
type MockReadout = {
  text: string;
  fraction: number;
  full: boolean;
  note: string;
  kept: string | null;
};
let mockStorageReadout: MockReadout | null = null;
let mockStorageSettled = true;
jest.mock('@stxapps/react', () => ({
  ...jest.requireActual('@stxapps/react'),
  useStorageReadout: () => ({ readout: mockStorageReadout, settled: mockStorageSettled }),
}));

const useEntitlementsMock = useEntitlements as jest.Mock;
const useSyncMock = useSync as jest.Mock;
const fetchStorePlanProductsMock = fetchStorePlanProducts as jest.Mock;
const restoreStorePurchasesMock = restoreStorePurchases as jest.Mock;
const storeOffersFreeTrialMock = storeOffersFreeTrial as jest.Mock;

const FREE = {
  plan: 'free',
  status: 'none',
  source: null,
  expiresAt: null,
  willRenew: false,
} as const;

// Bought on the web, which is why the store had nothing to restore. Fixed date:
// the box prints it through toLocaleDateString, and a moving one would make the
// rendered string depend on the day the suite runs.
const PLUS_ON_PADDLE = {
  plan: 'plus',
  status: 'active',
  source: 'paddle',
  expiresAt: Date.UTC(2027, 0, 15),
  willRenew: true,
} as const;

const NO_PURCHASES = 'No purchases to restore on this store account.';

// Read on every render, so assigning it mid-test is how the account's real plan
// "arrives" — the next render after any state change picks it up, which is what
// the query does when refetch resolves with a wider fold.
let subscription: typeof FREE | typeof PLUS_ON_PADDLE = FREE;

beforeEach(() => {
  subscription = FREE;
  mockStorageReadout = null;
  mockStorageSettled = true;
  useEntitlementsMock.mockImplementation(() => ({
    subscription,
    isLoading: false,
    refetch: jest.fn(() => Promise.resolve({ data: subscription })),
  }));
  useSyncMock.mockReturnValue({ requestSync: jest.fn() });
  // No store on this device, the same shape the section's own catch writes: the
  // cards render at the planning price with a disabled button.
  fetchStorePlanProductsMock.mockResolvedValue({});
  restoreStorePurchasesMock.mockResolvedValue(null);
  storeOffersFreeTrialMock.mockResolvedValue(false);
});

// The card used to show only the price, which reads as "charged today" to
// someone the store is about to give 14 free days. The line is shown only when
// the store says THIS account gets the trial (lib/iap.ts, storeOffersFreeTrial),
// since a store trial is once per account.
const PLUS_PRODUCT = { id: 'plus', platform: 'ios', displayPrice: '€49.00' };

test('states the free trial on the upgrade card when the store offers it', async () => {
  fetchStorePlanProductsMock.mockResolvedValue({ plus: PLUS_PRODUCT });
  storeOffersFreeTrialMock.mockResolvedValue(true);
  const { getByTestId, getByText } = await render(<SubscriptionSection />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(storeOffersFreeTrialMock).toHaveBeenCalledWith(PLUS_PRODUCT);
  expect(getByTestId('subscription-price-plus')).toHaveTextContent('€49.00/year');
  expect(getByText('14-day free trial, then €49.00/year. Cancel any time.')).toBeTruthy();
});

test('omits the trial line when this store account is not eligible', async () => {
  fetchStorePlanProductsMock.mockResolvedValue({ plus: PLUS_PRODUCT });
  const { getByTestId, queryByTestId } = await render(<SubscriptionSection />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(getByTestId('subscription-price-plus')).toHaveTextContent('€49.00/year');
  expect(queryByTestId('subscription-trial-plus')).toBeNull();
});

// The products and the trial answer land together. Committing the products
// first enabled the Upgrade button and THEN dropped the trial line in above it,
// moving the button right after it became pressable.
test('holds the cards until the trial check answers, then shows price and trial at once', async () => {
  fetchStorePlanProductsMock.mockResolvedValue({ plus: PLUS_PRODUCT });
  let answerTrial: (eligible: boolean) => void = () => undefined;
  storeOffersFreeTrialMock.mockReturnValue(
    new Promise<boolean>((resolve) => {
      answerTrial = resolve;
    }),
  );
  const { getByTestId, queryByTestId } = await render(<SubscriptionSection />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  // Products are in, the eligibility check isn't: nothing drawn yet.
  expect(storeOffersFreeTrialMock).toHaveBeenCalledWith(PLUS_PRODUCT);
  expect(queryByTestId('subscription-upgrade-plus')).toBeNull();

  await act(async () => {
    answerTrial(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(getByTestId('subscription-price-plus')).toHaveTextContent('€49.00/year');
  expect(getByTestId('subscription-trial-plus')).toBeTruthy();
  expect(getByTestId('subscription-upgrade-plus')).toBeEnabled();
});

test('clears the restore notice when the status is refreshed', async () => {
  const { getByText, queryByText } = await render(<SubscriptionSection />);
  // Flush the catalog effect, so its setState doesn't land outside act().
  await act(async () => {
    await Promise.resolve();
  });

  await act(async () => {
    await fireEvent.press(getByText('Restore purchases'));
  });
  expect(getByText(NO_PURCHASES)).toBeTruthy();

  // The web purchase is what Refresh finds — the verdict above is now false.
  subscription = PLUS_ON_PADDLE;
  await act(async () => {
    await fireEvent.press(getByText('Refresh'));
  });

  expect(getByText('Plus')).toBeTruthy();
  expect(queryByText(NO_PURCHASES)).toBeNull();
});

// The section used to print whatever was thrown. On this path that is the store
// library's canned string or ApiError's status line — never a sentence written
// for a customer (lib/iap.ts, storeFailureMessage, which owns the wording and
// is mocked here: this pins only that the section ASKS it).
test('shows the mapped sentence for a failed restore, never the thrown message', async () => {
  restoreStorePurchasesMock.mockRejectedValue(new Error('Request failed with status 409'));
  const { getByText, queryByText } = await render(<SubscriptionSection />);
  await act(async () => {
    await Promise.resolve();
  });

  await act(async () => {
    await fireEvent.press(getByText('Restore purchases'));
  });

  expect(getByText('Could not restore your purchases. Please try again.')).toBeTruthy();
  expect(queryByText('Request failed with status 409')).toBeNull();
});

// Inside the current-plan box, after what the plan includes — bracemark-web's
// spec pins the same placement against its named group.
test('shows the storage readout for a plan with a published ceiling', async () => {
  subscription = PLUS_ON_PADDLE;
  mockStorageReadout = {
    text: '1.2 GB of 5 GB used',
    fraction: 0.24,
    full: false,
    note: 'Images take the most storage: previews and the images in read-mode copies.',
    kept: null,
  };
  const { getByTestId, getByText } = await render(<SubscriptionSection />);
  await act(async () => {
    await Promise.resolve();
  });

  expect(getByTestId('storage-usage')).toBeTruthy();
  expect(getByText('1.2 GB of 5 GB used')).toBeTruthy();
});

// A lapsed Plus account keeps Plus's ceiling, so its box says Free over "of
// 5 GB" — the line is what keeps the two from disagreeing.
test('says where the ceiling came from when it outlived the plan', async () => {
  mockStorageReadout = {
    text: '1.2 GB of 5 GB used',
    fraction: 0.24,
    full: false,
    note: 'Images take the most storage: previews and the images in read-mode copies.',
    kept: 'Your 5 GB of storage comes from your earlier Plus plan.',
  };
  const { getByTestId, getByText } = await render(<SubscriptionSection />);
  await act(async () => {
    await Promise.resolve();
  });

  expect(getByTestId('subscription-plan')).toHaveTextContent('Free');
  expect(getByText('Your 5 GB of storage comes from your earlier Plus plan.')).toBeTruthy();
});

// The readout is the plan box's last block; drawn after the screen was up, it
// grew the box under the user. So the first paint waits for it on every plan.
test('holds the screen until the storage read settles, capped', async () => {
  jest.useFakeTimers();
  try {
    subscription = PLUS_ON_PADDLE;
    mockStorageSettled = false;
    const { getByText, queryByTestId, getByTestId } = await render(<SubscriptionSection />);
    expect(getByText('Loading your subscription…')).toBeTruthy();
    expect(queryByTestId('subscription-plan')).toBeNull();

    await act(() => {
      // REVEAL_WAIT_MS (3000) in the section.
      jest.advanceTimersByTime(3000);
    });

    expect(getByTestId('subscription-plan')).toHaveTextContent('Plus');
    expect(queryByTestId('storage-usage')).toBeNull();
  } finally {
    jest.useRealTimers();
  }
});

test('draws no storage line when the readout has nothing to show', async () => {
  const { queryByTestId } = await render(<SubscriptionSection />);
  await act(async () => {
    await Promise.resolve();
  });

  expect(queryByTestId('storage-usage')).toBeNull();
});
