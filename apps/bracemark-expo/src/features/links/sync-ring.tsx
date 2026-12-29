import { useEffect } from 'react';
import { type ColorValue, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Circle } from 'react-native-svg';
import { Check } from 'lucide-react-native';
import { useCSSVariable } from 'uniwind';

import type { SyncIndicator } from '@stxapps/react';

import { Icon } from '../../components/ui/icon';

// The ring around the ⋯ button while a sync moves something, and the check when it ends —
// the port of bracemark-web's links `_components/sync-ring.tsx`, which says why it is
// hidden from assistive tech. WHEN it shows is `useSyncIndicator`'s (@stxapps/react).
//
// react-native-svg takes its colours as props, so they come from the active theme by
// variable, as the dog-eared card's do.
const SIZE = 36; // the button's own box, `size-9`
const RADIUS = 17;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const ASKING_ARC = 0.25;
const MIN_ARC = 0.04;
const TURN_MS = 1000;
const FILL_MS = 200;

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

export function SyncRing({ indicator }: { indicator: SyncIndicator }) {
  return indicator.kind === 'hidden' ? null : <Ring indicator={indicator} />;
}

function Ring({ indicator }: { indicator: Exclude<SyncIndicator, { kind: 'hidden' }> }) {
  const [track, stroke] = useCSSVariable(['--color-border', '--color-primary']);
  const done = indicator.kind === 'done';
  const fraction = done ? 1 : indicator.fraction;
  const asking = fraction === null;
  const arc = asking ? ASKING_ARC : Math.max(MIN_ARC, fraction);

  const filled = useSharedValue(arc);
  useEffect(() => {
    filled.set(
      withTiming(arc, {
        duration: FILL_MS,
        easing: Easing.linear,
        reduceMotion: ReduceMotion.System,
      }),
    );
  }, [filled, arc]);
  const arcProps = useAnimatedProps(() => ({
    strokeDashoffset: CIRCUMFERENCE * (1 - filled.get()),
  }));

  // Turns only while there is no size to draw. Under the OS's reduced motion it stands
  // still at the same quarter arc.
  const turn = useSharedValue(0);
  useEffect(() => {
    if (!asking) {
      cancelAnimation(turn);
      turn.set(0);
      return;
    }
    turn.set(
      withRepeat(
        withTiming(360, { duration: TURN_MS, easing: Easing.linear }),
        -1,
        false,
        undefined,
        ReduceMotion.System,
      ),
    );
    return () => cancelAnimation(turn);
  }, [turn, asking]);
  const turnStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${turn.get() - 90}deg` }],
  }));

  return (
    <View
      aria-hidden
      testID={done ? 'links-sync-done' : 'links-syncing'}
      pointerEvents="none"
      className="absolute inset-0"
    >
      <Animated.View style={turnStyle}>
        <Svg width={SIZE} height={SIZE} fill="none">
          <Circle cx={18} cy={18} r={RADIUS} strokeWidth={2} stroke={asColor(track)} />
          <AnimatedCircle
            cx={18}
            cy={18}
            r={RADIUS}
            strokeWidth={2}
            strokeLinecap="round"
            stroke={asColor(stroke)}
            strokeDasharray={CIRCUMFERENCE}
            animatedProps={arcProps}
          />
        </Svg>
      </Animated.View>
      {done && (
        <View className="absolute -right-0.5 -bottom-0.5 size-3.5 items-center justify-center rounded-full bg-primary">
          <Icon as={Check} className="size-2.5 text-primary-foreground" strokeWidth={3} />
        </View>
      )}
    </View>
  );
}

// `useCSSVariable` can hand back an already-processed colour int, which RN accepts at
// runtime and `ColorValue` doesn't admit (components/dog-eared-card.tsx).
const asColor = (value: string | number | undefined) => value as ColorValue | undefined;
