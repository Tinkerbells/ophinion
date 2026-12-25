/*
 * Copyright (c) 2025 Founded Labs.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from React Native Reusables (https://github.com/founded-labs/react-native-reusables),
 * commit 7df9e76c65c6f866a0865aa2697635c162d3484f:
 * packages/registry/src/nativewind/components/ui/switch.tsx.
 * Thumb travel and track feedback follow transitions.dev (https://transitions.dev) toggle recipe.
 * React Native Reusables portions: MIT License. See THIRD_PARTY_NOTICES.md.
 */

import { useTheme } from '../../../theme';
import { AnimatedView } from './control-motion';
import { ToggleRow } from './toggle-row';
import { switchThumbStyle, switchTrackStyle } from './toggle-variants';

export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
  testID?: string;
}

export function Switch({
  checked,
  onCheckedChange,
  label,
  description,
  disabled = false,
  testID,
}: SwitchProps) {
  const colors = useTheme();

  return (
    <ToggleRow
      role="switch"
      checked={checked}
      onCheckedChange={onCheckedChange}
      label={label}
      description={description}
      disabled={disabled}
      testID={testID}
      align="between"
    >
      {({ pressed, reduced }) => (
        <AnimatedView
          accessible={false}
          testID={testID ? `${testID}-track` : undefined}
          style={switchTrackStyle(colors, { checked, pressed, reduced })}
        >
          <AnimatedView
            accessible={false}
            testID={testID ? `${testID}-thumb` : undefined}
            style={switchThumbStyle(colors, { checked, reduced })}
          />
        </AnimatedView>
      )}
    </ToggleRow>
  );
}
