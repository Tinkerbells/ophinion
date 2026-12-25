import { Pressable, type ViewStyle } from 'react-native';
import Animated, {
  cubicBezier,
  type CSSStyle,
  type CSSTransitionDuration,
} from 'react-native-reanimated';
import { cssInterop } from 'nativewind';

import { motion, useReducedMotion } from '../../../motion';

const EASE = cubicBezier(...motion.ease);

// Reanimated wrappers drop NativeWind's built-in className interop; register it explicitly.
export const AnimatedPressable = cssInterop(Animated.createAnimatedComponent(Pressable), {
  className: 'style',
});

export const AnimatedView = cssInterop(Animated.View, { className: 'style' });

export type ControlMotionProperty = 'transform' | 'backgroundColor' | 'borderColor' | 'opacity';

const DEFAULT_PROPERTIES: readonly ControlMotionProperty[] = [
  'transform',
  'backgroundColor',
  'opacity',
];

export interface ControlMotionOptions {
  readonly pressed?: boolean;
  readonly hovered?: boolean;
  readonly disabled?: boolean;
  /** Enables the press dip. Omit to leave transform untouched. */
  readonly pressScale?: number;
  readonly releaseDuration?: number;
  readonly properties?: readonly ControlMotionProperty[];
}

function transitionDuration(
  property: ControlMotionProperty,
  pressed: boolean,
  hovered: boolean,
  active: boolean,
  releaseDuration: number,
): number {
  if (property === 'transform') {
    if (!active) return 0;
    return pressed ? motion.micro : releaseDuration;
  }
  return active && (pressed || hovered) ? motion.hoverIn : motion.hoverOut;
}

export function useControlMotion({
  pressed = false,
  hovered = false,
  disabled = false,
  pressScale,
  releaseDuration = motion.quick,
  properties = DEFAULT_PROPERTIES,
}: ControlMotionOptions = {}): CSSStyle<ViewStyle> {
  const reduced = useReducedMotion();
  const active = !disabled;
  const animatedProperties = properties.filter(
    (property) => property !== 'transform' || pressScale !== undefined,
  );
  const style: CSSStyle<ViewStyle> = {};
  if (pressScale !== undefined) {
    style.transform = [{ scale: active && pressed && !reduced ? pressScale : 1 }];
  }
  if (animatedProperties.length === 0) return style;
  style.transitionProperty = [...animatedProperties];
  style.transitionDuration = animatedProperties.map((property): CSSTransitionDuration =>
    reduced
      ? '0ms'
      : `${transitionDuration(property, pressed, hovered, active, releaseDuration)}ms`,
  );
  style.transitionTimingFunction = EASE;
  return style;
}
