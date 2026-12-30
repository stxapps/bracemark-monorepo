/**
 * @jest-environment jsdom
 */
// The change can't be undone, so what matters is the order: nothing is sent until the new
// password has been typed back from wherever it was saved, and "nothing changed" is only
// said while that is known.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';

import {
  KEY_CHANGE_COPY,
  RotatedSignInFailedError,
  RotationBlockedError,
  RotationUnconfirmedError,
} from '@stxapps/react';
import { loadPasswordScorer } from '@stxapps/web-ui/components/auth/password-strength';

import { ChangeKeyView } from './change-key-view';

const mockPrepare = jest.fn();
const mockCommit = jest.fn();
let mockMoving = false;
let mockBgSyncStatus = 'idle';
jest.mock('@stxapps/web-react', () => ({
  InvalidCredentialsError: class extends Error {},
  InvalidRecoveryCodeError: class extends Error {},
  downloadBlob: jest.fn(),
  useAuth: () => ({ username: 'wit_e2e' }),
  useSync: () => ({ bgSyncStatus: mockBgSyncStatus }),
  useRotateKeys: () => ({
    prepare: { mutateAsync: mockPrepare },
    commit: { mutateAsync: mockCommit },
  }),
}));
jest.mock('@stxapps/react', () => ({
  ...jest.requireActual('@stxapps/react'),
  useApiClient: () => ({ call: async () => ({ usedBytes: 0, fileCount: 0 }) }),
  useDataMove: () => ({ moving: mockMoving }),
  useSignOutOthers: () => ({ mutate: jest.fn() }),
}));

const ROTATION = { username: 'wit_e2e', recoveryCode: 'NEWCODE-1', blockedCount: 0 };
const onBack = jest.fn();
const onStep = jest.fn();
function mount() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <ChangeKeyView onStep={onStep} onBack={onBack} />
    </QueryClientProvider>,
  );
}
const button = (name: string) => screen.getByRole('button', { name });
const press = (name: string) => act(async () => void fireEvent.click(button(name)));
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const newPassword = () =>
  (document.getElementById('ck-new-password') as HTMLInputElement | null)?.value ?? '';

// Through the first screen, with the password it generated.
async function toSave(): Promise<string> {
  mount();
  const generated = newPassword();
  type('Current password', 'old password');
  await press(KEY_CHANGE_COPY.prepare);
  return generated;
}

beforeEach(() => {
  mockPrepare.mockReset().mockResolvedValue(ROTATION);
  mockCommit.mockReset().mockResolvedValue({});
  mockMoving = false;
  mockBgSyncStatus = 'idle';
  onStep.mockClear();
});

it('says what it costs before anything is typed, and needs the proof', async () => {
  mount();
  for (const fact of KEY_CHANGE_COPY.facts) expect(screen.getByText(fact)).toBeTruthy();
  await press(KEY_CHANGE_COPY.prepare);
  expect(screen.getByRole('alert').textContent).toContain('Enter your current password.');
  expect(mockPrepare).not.toHaveBeenCalled();
});

it('can’t be started over one that isn’t finished', async () => {
  mockMoving = true;
  mount();
  expect((button(KEY_CHANGE_COPY.prepare) as HTMLButtonElement).disabled).toBe(true);
  // The new-password field loads its estimator on mount, and nothing above waits for it.
  // Left pending, it lands after the test and outside act() (docs/testing.md, _an update
  // that lands after `act()` returns_). The other tests' `press` already outlasts it.
  await act(async () => void (await loadPasswordScorer()));
});

it('says why it can’t go on, and stays on the first screen', async () => {
  mockPrepare.mockRejectedValue(new RotationBlockedError('unfinished'));
  await toSave();
  expect(screen.getByRole('alert').textContent).toMatch(/still being finished/);
});

it('changes nothing until the saved password has been typed back', async () => {
  const password = await toSave();
  expect(onStep).toHaveBeenLastCalledWith('save');
  expect(screen.getByText(password)).toBeTruthy();
  expect(screen.getByText('NEWCODE-1')).toBeTruthy();
  // A manager may still hold the current password for this site.
  expect(screen.getByLabelText(KEY_CHANGE_COPY.checkLabel).getAttribute('autocomplete')).toBe(
    'one-time-code',
  );

  await press(KEY_CHANGE_COPY.commit);
  expect(screen.getByRole('alert').textContent).toContain(KEY_CHANGE_COPY.checkEmpty);
  type(KEY_CHANGE_COPY.checkLabel, `${password}x`);
  await press(KEY_CHANGE_COPY.commit);
  expect(screen.getByRole('alert').textContent).toContain(KEY_CHANGE_COPY.checkMismatch);
  expect(mockCommit).not.toHaveBeenCalled();

  type(KEY_CHANGE_COPY.checkLabel, password);
  await press(KEY_CHANGE_COPY.commit);
  expect(mockCommit).toHaveBeenCalledWith(ROTATION);
  expect(screen.getByText(KEY_CHANGE_COPY.done)).toBeTruthy();
  // Neither secret outlives the screen that showed it.
  expect(document.body.textContent).not.toContain(password);
  expect(document.body.textContent).not.toContain('NEWCODE-1');
});

it('can be left from the second screen, and says the old ones still work', async () => {
  await toSave();
  await press(KEY_CHANGE_COPY.cancel);
  expect(screen.getByRole('status').textContent).toBe(KEY_CHANGE_COPY.cancelled);
  expect(mockCommit).not.toHaveBeenCalled();
});

describe('after it was sent', () => {
  const sendAnd = async (error: Error) => {
    mockCommit.mockRejectedValueOnce(error);
    const password = await toSave();
    type(KEY_CHANGE_COPY.checkLabel, password);
    await press(KEY_CHANGE_COPY.commit);
  };

  it('keeps both secrets up and offers the same change again when no answer came', async () => {
    await sendAnd(new RotationUnconfirmedError());
    expect(screen.queryByText(KEY_CHANGE_COPY.saveIntro)).toBeNull();
    expect(screen.queryByRole('button', { name: KEY_CHANGE_COPY.cancel })).toBeNull();
    expect(screen.getByText('NEWCODE-1')).toBeTruthy();

    await press(KEY_CHANGE_COPY.commit);
    expect(mockCommit.mock.calls).toEqual([[ROTATION], [ROTATION]]);
    expect(screen.getByText(KEY_CHANGE_COPY.done)).toBeTruthy();
  });

  it('leaves nothing to press when it worked and only the sign-in failed', async () => {
    await sendAnd(new RotatedSignInFailedError());
    expect(screen.queryByRole('button', { name: KEY_CHANGE_COPY.commit })).toBeNull();
    expect(screen.queryByRole('button', { name: KEY_CHANGE_COPY.cancel })).toBeNull();
    expect(screen.getByRole('alert').textContent).toMatch(/Sign in with your new password/);
  });

  it('can still be left after a refusal, which changed nothing', async () => {
    await sendAnd(new RotationBlockedError('moved'));
    expect(button(KEY_CHANGE_COPY.cancel)).toBeTruthy();
  });
});

it('says it is finished only once a sync has gone through', async () => {
  mockBgSyncStatus = 'syncing';
  const password = await toSave();
  type(KEY_CHANGE_COPY.checkLabel, password);
  await press(KEY_CHANGE_COPY.commit);
  expect(screen.getByText(KEY_CHANGE_COPY.doneNext('tab'))).toBeTruthy();
});
