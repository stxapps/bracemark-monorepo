import { render } from '@testing-library/react';

import { CloseGuard } from './close-guard';

let mockStatus = 'idle';
let mockUnsent = false;
let mockHalted = false;
jest.mock('@stxapps/web-react', () => ({
  useSync: () => ({ bgSyncStatus: mockStatus }),
  useUnsentEdits: () => mockUnsent,
  useUpdateRequired: () => mockHalted,
}));

// Whether closing the tab now would ask.
function asks(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

const online = (value: boolean) =>
  jest.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(value);

describe('CloseGuard', () => {
  beforeEach(() => {
    mockStatus = 'syncing';
    mockUnsent = true;
    mockHalted = false;
    online(true);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each(['syncing', 'error'])('asks while an edit is unsent and sync is %s', (status) => {
    mockStatus = status;
    render(<CloseGuard />);
    expect(asks()).toBe(true);
  });

  // Staying open would change nothing, or there is nothing to lose.
  it.each<[string, () => void]>([
    ['nothing is unsent', () => (mockUnsent = false)],
    ['sync is paused', () => (mockStatus = 'paused')],
    ['the account is full', () => (mockStatus = 'blocked-capacity')],
    ['the browser is offline', () => online(false)],
    ['a newer build has the store', () => (mockHalted = true)],
  ])('lets the tab close when %s', (_name, arrange) => {
    arrange();
    render(<CloseGuard />);
    expect(asks()).toBe(false);
  });

  it('stops asking once the edit is sent, and once it is gone', () => {
    const { rerender, unmount } = render(<CloseGuard />);
    mockUnsent = false;
    rerender(<CloseGuard />);
    expect(asks()).toBe(false);

    mockUnsent = true;
    rerender(<CloseGuard />);
    unmount();
    expect(asks()).toBe(false);
  });
});
