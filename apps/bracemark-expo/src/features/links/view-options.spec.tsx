import { Dimensions, Pressable, Text as RNText } from 'react-native';
import { cleanup, fireEvent, render, screen } from '@testing-library/react-native';

import { SheetHost } from '../../components/ui/sheet';
import { useViewOptions, ViewOptionsHost } from './view-options';

// View options on expo (docs/link-layouts.md, _the two places to edit_): the
// layout as a segmented control over the chosen layout's rows, in a sheet that is
// a bottom sheet on a phone and, on a wide window, web's popover — a card under
// the ⋯ over an UNdimmed list, so a change is seen landing on the rows behind it.
//
// Silent failures held here, none of which a type or a lint sees:
//   - a table chosen on web leaves NO segment selected here (expo has two), and
//     without the line that says why, the control just looks broken;
//   - a segment press has to reach the synced write;
//   - the wide shape: dropping `widePlacement` (or the sheet ignoring it) puts the
//     centred, dimmed form card back over the very rows being changed.

let mockLayout = 'list';
const mockSetLinksLayout = jest.fn(() => Promise.resolve());
jest.mock('@stxapps/expo-react', () => {
  const { DEFAULT_LAYOUT_OPTIONS } = jest.requireActual('@stxapps/shared');
  return {
    useSettings: () => ({
      linksLayout: mockLayout,
      linksLayoutSource: 'sync',
      layoutOptions: DEFAULT_LAYOUT_OPTIONS,
      sortOn: 'updatedAt',
      sortOrder: 'desc',
    }),
    useSettingMutations: () => ({
      setLinksLayout: mockSetLinksLayout,
      setLayoutOptions: jest.fn(() => Promise.resolve()),
      setSort: jest.fn(() => Promise.resolve()),
    }),
  };
});
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn() }),
  // The sheet gates Android's back on its route being the focused one
  // (components/ui/sheet.tsx); there is no navigator here.
  useIsFocused: () => true,
}));
// The platform Switch reads theme colours through Uniwind; the rows aren't the
// subject here.
jest.mock('../../components/ui/switch', () => {
  const { Switch } = jest.requireActual('react-native') as typeof import('react-native');
  return { Switch };
});

function Opener() {
  const { openViewOptions } = useViewOptions();
  return (
    <Pressable testID="open" onPress={openViewOptions}>
      <RNText>open</RNText>
    </Pressable>
  );
}

async function openSheet() {
  await render(
    <SheetHost>
      <ViewOptionsHost>
        <Opener />
      </ViewOptionsHost>
    </SheetHost>,
  );
  await fireEvent.press(screen.getByTestId('open'));
}

const checked = (name: string) =>
  screen.getByRole('radio', { name }).props.accessibilityState?.checked === true;

// The sheet's backdrop: the full-window Pressable that takes the dismissing tap —
// its native view, which carries the classes and the press handler (`onClick`).
const backdropClass = () =>
  String(
    screen.container.queryAll(
      (node) =>
        typeof node.props.className === 'string' &&
        (node.props.className as string).startsWith('absolute inset-0') &&
        typeof node.props.onClick === 'function',
    )[0]?.props.className,
  );

const phone = Dimensions.get('window');
const tablet = { ...phone, width: 1024, height: 1366 };

beforeEach(() => {
  mockLayout = 'list';
  jest.clearAllMocks();
});

describe('View options (expo)', () => {
  it('chooses the layout from a radio group, and a segment press writes it', async () => {
    await openSheet();
    // Named on the container, which RN leaves non-accessible (it would swallow its
    // radios), so RNTL won't match it by name; the prop is what reaches the OS.
    const groups = screen.container.queryAll((node) => node.props.role === 'radiogroup');
    expect(groups).toHaveLength(1);
    expect(groups[0].props['aria-label']).toBe('Layout');
    expect(checked('List')).toBe(true);
    expect(checked('Card')).toBe(false);
    await fireEvent.press(screen.getByRole('radio', { name: 'Card' }));
    expect(mockSetLinksLayout).toHaveBeenCalledWith('card');
  });

  it('says why no segment is selected when the layout is the web-only table', async () => {
    mockLayout = 'table';
    await openSheet();
    expect(checked('List')).toBe(false);
    expect(checked('Card')).toBe(false);
    expect(screen.getByText(/table layout is web-only/)).toBeTruthy();
  });

  it('keeps that line out of the way of a layout this app can show', async () => {
    await openSheet();
    expect(screen.queryByText(/table layout is web-only/)).toBeNull();
  });

  describe('on a wide window', () => {
    beforeEach(() => Dimensions.set({ window: tablet, screen: tablet }));
    // Unmount first: RNTL's own cleanup is a top-level afterEach, which jest runs
    // after this one, so the sheet would still be subscribed to the window and
    // re-render outside act (docs/testing.md, _an update that lands after act()_).
    afterEach(async () => {
      await cleanup();
      Dimensions.set({ window: phone, screen: phone });
    });

    it('opens over an undimmed list, where web opens its popover', async () => {
      await openSheet();
      expect(backdropClass()).toContain('bg-transparent');
      expect(backdropClass()).not.toContain('bg-black');
    });
  });

  it('is a dimmed bottom sheet on a phone', async () => {
    await openSheet();
    expect(backdropClass()).toContain('bg-black/50');
  });
});
