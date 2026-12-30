/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/components/context-window-meter.tsx and
 * packages/app/src/components/context-window-details.tsx (ring geometry, thresholds,
 * accessible summary details and labels). Host usage/account tooling and cost metrics are omitted.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';

import { useLayout } from '../../../environment';
import { useMessages } from '../../../messages';
import { useTheme } from '../../../theme';
import type { Colors } from '../../../tokens';
import { PressHighlight } from '../controls/button';
import { AnimatedView } from '../controls/control-motion';
import { useSurfaceMotion } from './surface-motion';
import { Text } from '../layout';
import { AdaptiveModalSheet } from '../overlays';
import {
  contextUsageTone,
  formatTokenCount,
  getContextUsagePercentage,
  type ContextUsageTone,
} from './model-context.utils';

export interface ModelContextProps {
  readonly contextWindow?: number;
  readonly usedTokens?: number;
}

const RING_SIZE = 16;
const RING_RADIUS = 7;
const RING_STROKE_WIDTH = 2;
const MAX_PERCENTAGE = 100;
const TONE_COLOR: Record<ContextUsageTone, keyof Colors> = {
  default: 'foregroundMuted',
  warning: 'statusWarning',
  danger: 'statusDanger',
};

function clampPercentage(value: number): number {
  return Math.max(0, Math.min(MAX_PERCENTAGE, value));
}

function ContextRing({
  percentage,
  trackColor,
  progressColor,
}: {
  readonly percentage: number | null;
  readonly trackColor: string;
  readonly progressColor: string;
}) {
  const center = RING_SIZE / 2;
  const circumference = 2 * Math.PI * RING_RADIUS;
  const progress = percentage === null ? null : clampPercentage(percentage);
  return (
    <Svg width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} aria-hidden>
      <Circle
        cx={center}
        cy={center}
        r={RING_RADIUS}
        fill="none"
        stroke={trackColor}
        strokeWidth={RING_STROKE_WIDTH}
      />
      {progress !== null ? (
        <Circle
          cx={center}
          cy={center}
          r={RING_RADIUS}
          fill="none"
          stroke={progressColor}
          strokeWidth={RING_STROKE_WIDTH}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference - (progress / MAX_PERCENTAGE) * circumference}
          transform={`rotate(-90 ${center} ${center})`}
        />
      ) : null}
    </Svg>
  );
}

/** Pointer users can inspect usage without leaving the composer. */
export function ModelContext({ contextWindow, usedTokens }: ModelContextProps) {
  const colors = useTheme();
  const t = useMessages();
  const { smallHeight, touch } = useLayout();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const root = useRef<View>(null);
  const card = useSurfaceMotion(detailsOpen && !touch);
  useEffect(() => {
    if (touch || !detailsOpen || typeof document === 'undefined') return;
    function dismiss(event: KeyboardEvent) {
      if (event.key === 'Escape') setDetailsOpen(false);
    }
    function outside(event: PointerEvent) {
      const node: unknown = root.current;
      if (
        node instanceof HTMLElement &&
        event.target instanceof Node &&
        !node.contains(event.target)
      )
        setDetailsOpen(false);
    }
    document.addEventListener('keydown', dismiss);
    document.addEventListener('pointerdown', outside, true);
    return () => {
      document.removeEventListener('keydown', dismiss);
      document.removeEventListener('pointerdown', outside, true);
    };
  }, [detailsOpen, touch]);
  const percentage = getContextUsagePercentage(contextWindow, usedTokens);
  const roundedPercentage = percentage === null ? null : Math.round(percentage);
  const hasUsage =
    roundedPercentage !== null &&
    contextWindow !== undefined &&
    usedTokens !== undefined &&
    Number.isFinite(contextWindow) &&
    Number.isFinite(usedTokens);
  const tone = percentage === null ? 'default' : contextUsageTone(percentage);
  const accessibilityLabel =
    roundedPercentage === null
      ? t('contextNoDataLabel')
      : t('contextUsedLabel', { percent: roundedPercentage });

  const details = (
    <View className="gap-2">
      {hasUsage ? (
        <>
          <Text variant="label">{t('contextPercentUsed', { percent: roundedPercentage })}</Text>
          <Text variant="caption" muted>
            {t('contextTokens', {
              used: formatTokenCount(usedTokens),
              total: formatTokenCount(contextWindow),
            })}
          </Text>
        </>
      ) : (
        <Text muted>{t('noContextData')}</Text>
      )}
    </View>
  );
  return (
    <View
      ref={root}
      onPointerEnter={() => !touch && setDetailsOpen(true)}
      onPointerLeave={() => !touch && setDetailsOpen(false)}
      onFocus={() => !touch && setDetailsOpen(true)}
      onBlur={() => !touch && setDetailsOpen(false)}
    >
      <PressHighlight
        testID="model-context"
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ expanded: detailsOpen }}
        onPress={() => setDetailsOpen(true)}
        className="shrink-0 items-center justify-center rounded-full"
        style={{ width: smallHeight, height: smallHeight, minHeight: smallHeight }}
        hoverStyle={{ backgroundColor: colors.surface2 }}
        highlightStyle={{ backgroundColor: colors.interactionPressed }}
      >
        <ContextRing
          percentage={percentage}
          trackColor={colors.border}
          progressColor={colors[TONE_COLOR[tone]]}
        />
      </PressHighlight>
      {touch && (
        <AdaptiveModalSheet
          open={detailsOpen}
          title={t('contextWindow')}
          onClose={() => setDetailsOpen(false)}
        >
          {details}
        </AdaptiveModalSheet>
      )}
      {!touch && card.present && (
        <AnimatedView
          role="dialog"
          accessibilityLabel={t('contextWindow')}
          aria-hidden={!detailsOpen}
          style={[
            {
              position: 'absolute',
              bottom: smallHeight,
              right: 0,
              width: 196,
              paddingBottom: 8,
              transformOrigin: 'right bottom',
              zIndex: 20,
              pointerEvents: detailsOpen ? 'auto' : 'none',
            },
            card.style,
          ]}
        >
          <View className="gap-2 rounded-lg border border-border bg-surface1 p-3">
            <Text variant="title">{t('contextWindow')}</Text>
            {details}
          </View>
        </AnimatedView>
      )}
    </View>
  );
}
