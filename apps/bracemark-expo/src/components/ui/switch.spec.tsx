import { StyleSheet } from 'react-native';
import { render, screen } from '@testing-library/react-native';

import { Switch } from './switch';

// ALIGNMENT (switch.tsx's header). React Native's Switch composes
// `alignSelf: 'flex-start'` under whatever style it is given, so unless the kit
// hands the choice back to the row, every switch pins to its row's top. That is
// invisible here and in a screenshot of a 31pt switch in a 31pt row; it showed on
// iOS 26, where the switch is 28pt tall in 44pt option rows and sat 8pt above its
// label. Nothing but this spec would notice the kit's override going away.

// Read off the native view RN's Switch renders, where its own `flex-start` and
// the kit's override have already been composed — the style that lands.
const flat = () => StyleSheet.flatten(screen.getByRole('switch').props.style) ?? {};

it("follows its row's align-items rather than RN's flex-start", async () => {
  await render(<Switch value={false} onValueChange={jest.fn()} accessibilityLabel="Tags" />);
  expect(flat().alignSelf).toBe('auto');
});

it("still lets a call site's own style win", async () => {
  await render(
    <Switch
      value
      onValueChange={jest.fn()}
      accessibilityLabel="Tags"
      style={{ alignSelf: 'flex-end' }}
    />,
  );
  expect(flat().alignSelf).toBe('flex-end');
});
