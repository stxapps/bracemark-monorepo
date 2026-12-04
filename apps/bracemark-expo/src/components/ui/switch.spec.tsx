import { StyleSheet, Switch as RNSwitch } from 'react-native';
import { render, screen } from '@testing-library/react-native';

import { Switch } from './switch';

// ALIGNMENT (switch.tsx's header). React Native's Switch composes
// `alignSelf: 'flex-start'` under whatever style it is given, so unless the kit
// hands the choice back to the row, every switch pins to its row's top. That is
// invisible here and in a screenshot of a 31pt switch in a 31pt row; it showed on
// iOS 26, where the switch is 28pt tall in 44pt option rows and sat 8pt above its
// label. Nothing but this spec would notice the kit's override going away.

const flat = () => StyleSheet.flatten(screen.UNSAFE_getByType(RNSwitch).props.style) ?? {};

it("follows its row's align-items rather than RN's flex-start", () => {
  render(<Switch value={false} onValueChange={jest.fn()} accessibilityLabel="Tags" />);
  expect(flat().alignSelf).toBe('auto');
});

it("still lets a call site's own style win", () => {
  render(
    <Switch
      value
      onValueChange={jest.fn()}
      accessibilityLabel="Tags"
      style={{ alignSelf: 'flex-end' }}
    />,
  );
  expect(flat().alignSelf).toBe('flex-end');
});
