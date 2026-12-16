import * as React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { Upload } from 'lucide-react-native';

import { Button } from './button';
import { DropdownMenu, DropdownMenuTrigger } from './dropdown-menu';
import { Icon } from './icon';
import { Text } from './text';

// The icons here carry no `className`, unlike every call site in the app. That
// prop reaches components through uniwind's augmentation in uniwind-env.d.ts,
// which tsconfig.spec.json doesn't include (tsconfig.json and the app config
// do) — so `<Icon className="size-4" />` compiles in the app and fails in a
// spec. Nothing is lost: the rule under test reads the child's TYPE, never its
// classes.
//
// The icon-edge padding (see button.tsx's header): the edge an icon sits
// against gets the smaller padding, and the flags come from the children, not
// from the call site. Asserting on the className the button's view receives —
// uniwind resolves it to styles at runtime, but what this rule decides IS the
// class, and that keeps the test free of a native style snapshot.
async function classNameOf(ui: React.ReactElement): Promise<string> {
  await render(ui);
  return String(screen.getByRole('button').props.className ?? '');
}

test('a leading icon trims the leading padding only', async () => {
  const cls = await classNameOf(
    <Button>
      <Icon as={Upload} />
      <Text>Choose a file</Text>
    </Button>,
  );
  expect(cls).toContain('pl-3');
  expect(cls).not.toContain('pr-3');
});

test('a trailing icon trims the trailing padding only', async () => {
  const cls = await classNameOf(
    <Button>
      <Text>Continue</Text>
      <Icon as={Upload} />
    </Button>,
  );
  expect(cls).toContain('pr-3');
  expect(cls).not.toContain('pl-3');
});

test('the trim follows the size', async () => {
  const cls = await classNameOf(
    <Button size="sm">
      <Icon as={Upload} />
      <Text>Sort</Text>
    </Button>,
  );
  expect(cls).toContain('pl-2.5');
});

// The two cases a marker prop would get wrong, and the reason the flags are
// derived: an icon with no label to balance against, and an icon that isn't
// rendered on this pass.
test('an icon-only button stays symmetric', async () => {
  const cls = await classNameOf(
    <Button size="sm">
      <Icon as={Upload} />
    </Button>,
  );
  expect(cls).not.toContain('pl-2.5');
});

test('a conditional icon takes its padding with it', async () => {
  const busy = false;
  const cls = await classNameOf(
    <Button>
      {busy && <Icon as={Upload} />}
      <Text>Save</Text>
    </Button>,
  );
  expect(cls).not.toContain('pl-3');
});

// THE TRIGGER COMPOSITION. Every ⋯ menu in the app is
// `<DropdownMenuTrigger asChild><Button …>`, which is how web spells it too. The
// primitive clones its child with its own `onPress` and with the ref it measures
// to place the menu, and both have to survive the hop through Button — a
// composite component, where they land on the inner Pressable only because it
// spreads its props. Nothing else renders that pair, and the failure is a menu
// that never opens.
test('a dropdown trigger reaches the Pressable inside Button', async () => {
  await render(
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="Link options">
          <Icon as={Upload} />
        </Button>
      </DropdownMenuTrigger>
    </DropdownMenu>,
  );
  // The chain is Slot → Button → Pressable. Pressing the button's view proves
  // the trigger's `onPress` arrived, and the menu opening proves its ref did
  // too: the trigger measures the view through it before it opens.
  const trigger = screen.getByRole('button', { name: 'Link options' });
  expect(String(trigger.props.className)).toContain('rounded-4xl');
  expect(String(trigger.props.className)).toContain('h-9');
  expect(trigger).not.toBeExpanded();
  await fireEvent.press(trigger);
  expect(trigger).toBeExpanded();
});

// The pressed label (PRESSED_TEXT in button.tsx). It is set from Pressable's own
// press state, not a `group-active:` class, which compiles to nothing on a device —
// so the class the label receives is the whole claim. `testOnly_pressed` holds the
// press the way a finger does.
async function labelClassOf(ui: React.ReactElement, label: string): Promise<string> {
  const { getByText } = await render(ui);
  return String(getByText(label).props.className ?? '');
}

test('a held destructive button steps its label to the strong red', async () => {
  const rest = await labelClassOf(
    <Button variant="destructive">
      <Text>Delete</Text>
    </Button>,
    'Delete',
  );
  expect(rest).toContain('text-destructive');
  expect(rest).not.toContain('text-destructive-strong');

  const held = await labelClassOf(
    <Button variant="destructive" testOnly_pressed>
      <Text>Delete</Text>
    </Button>,
    'Delete',
  );
  expect(held).toContain('text-destructive-strong');
  // Merged, not appended: two text colours would leave the winner to CSS order.
  expect(held.split(/\s+/)).not.toContain('text-destructive');
});

test('a held button of another variant keeps its label colour', async () => {
  const held = await labelClassOf(
    <Button variant="outline" testOnly_pressed>
      <Text>Cancel</Text>
    </Button>,
    'Cancel',
  );
  expect(held).not.toContain('destructive');
});

test('a render-prop child still receives the press state', async () => {
  const seen: boolean[] = [];
  await render(
    <Button testOnly_pressed>
      {({ pressed }) => {
        seen.push(pressed);
        return <Text>Go</Text>;
      }}
    </Button>,
  );
  expect(seen).toContain(true);
});
