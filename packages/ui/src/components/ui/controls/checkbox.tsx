/*
 * Copyright (c) 2025 Founded Labs.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from React Native Reusables (https://github.com/founded-labs/react-native-reusables),
 * commit 7df9e76c65c6f866a0865aa2697635c162d3484f:
 * packages/registry/src/nativewind/components/ui/checkbox.tsx.
 * Check sequencing and focus feedback follow transitions.dev (https://transitions.dev)
 * checkbox recipe. React Native Reusables portions: MIT License.
 * See THIRD_PARTY_NOTICES.md.
 */

import Svg, { Path } from 'react-native-svg';

import { useTheme } from '../../../theme';
import { AnimatedView } from './control-motion';
import { ToggleRow } from './toggle-row';
import { checkboxBoxStyle, checkboxCheckStyle, checkboxMetrics } from './toggle-variants';

export interface CheckboxProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
  testID?: string;
}

export function Checkbox({
  checked,
  onCheckedChange,
  label,
  description,
  disabled = false,
  testID,
}: CheckboxProps) {
  const colors = useTheme();

  return (
    <ToggleRow
      role="checkbox"
      checked={checked}
      onCheckedChange={onCheckedChange}
      label={label}
      description={description}
      disabled={disabled}
      testID={testID}
      align="start"
      controlFirst
    >
      {({ pressed, reduced }) => (
        <AnimatedView
          accessible={false}
          testID={testID ? `${testID}-box` : undefined}
          style={checkboxBoxStyle(colors, { checked, pressed, reduced })}
        >
          <AnimatedView
            accessible={false}
            testID={testID ? `${testID}-check` : undefined}
            style={checkboxCheckStyle({ checked, reduced })}
          >
            <Svg
              width={checkboxMetrics.checkSize}
              height={checkboxMetrics.checkSize}
              viewBox="0 0 10.1668 10.1668"
            >
              <Path
                d="M1 5.52L3.92 9.17L9.17 1"
                fill="none"
                stroke={colors.onAccent}
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </Svg>
          </AnimatedView>
        </AnimatedView>
      )}
    </ToggleRow>
  );
}
