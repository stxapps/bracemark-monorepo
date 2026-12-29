import { render, screen } from '@testing-library/react-native';

import { SyncRing } from './sync-ring';

// WHEN it shows is pinned in @stxapps/react (use-sync-indicator.spec.tsx). Here: that each
// state draws, and that none of it reaches a screen reader or renames the button it is on.
const hidden = { includeHiddenElements: true };

describe('SyncRing', () => {
  it('draws nothing at rest', async () => {
    await render(<SyncRing indicator={{ kind: 'hidden' }} />);
    expect(screen.toJSON()).toBeNull();
  });

  it.each([null, 0, 0.5])('draws a sync under way (%s), hidden from assistive tech', async (f) => {
    await render(<SyncRing indicator={{ kind: 'syncing', fraction: f }} />);
    expect(screen.getByTestId('links-syncing', hidden)).toBeTruthy();
    expect(screen.queryByTestId('links-syncing')).toBeNull();
  });

  it('draws the check when one ends', async () => {
    const { rerender } = await render(<SyncRing indicator={{ kind: 'syncing', fraction: null }} />);
    await rerender(<SyncRing indicator={{ kind: 'done' }} />);
    expect(screen.getByTestId('links-sync-done', hidden)).toBeTruthy();
    expect(screen.queryByTestId('links-syncing', hidden)).toBeNull();
  });
});
