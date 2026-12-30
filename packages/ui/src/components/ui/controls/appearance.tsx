// Adapted from T3 Code, apps/web/src/components/settings/{ThemeWireframe,ThemeSettings}.tsx.
// Copyright (c) 2026 T3 Tools Inc. MIT; see THIRD_PARTY_NOTICES.md.
import { View, type ViewStyle } from 'react-native';
import Check from 'lucide-react-native/icons/check';
import { dark, light, paper, metrics, radii, type Appearance, type Colors } from '../../../tokens';
import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { useMessages } from '../../../messages';
import { Text } from '../layout';
import { PressHighlight } from './button';

function Miniature({ colors: c, half }: { colors: Colors; half?: 'left' | 'right' }) {
  const line = c.foreground + '32';
  const edge = { borderWidth: 1, borderColor: line };
  const block = (
    left: number,
    top: number,
    width: number,
    height: number,
    backgroundColor: string,
    style?: ViewStyle,
  ) => (
    <View
      style={{
        position: 'absolute',
        left: `${left}%`,
        top: `${top}%`,
        width: `${width}%`,
        height: `${height}%`,
        backgroundColor,
        borderRadius: radii.sm,
        ...style,
      }}
    />
  );
  return (
    <View className="flex-1 overflow-hidden">
      <View
        style={{
          width: half ? '200%' : '100%',
          height: '100%',
          alignSelf: half === 'right' ? 'flex-end' : 'flex-start',
          backgroundColor: c.surface0,
        }}
      >
        {block(0, 0, 22, 100, c.sidebar, {
          borderRightWidth: 1,
          borderColor: line,
          borderRadius: 0,
        })}
        {block(3, 8, 16, 8, c.surface1, edge)}
        {block(3, 22, 16, 7, c.accentSoft)}
        {block(3, 32, 16, 7, c.messageUser, { opacity: 0.7 })}
        {block(3, 42, 16, 7, c.messageUser, { opacity: 0.5 })}
        {block(48, 11, 24, 9, c.messageUser)}
        {block(27, 28, 34, 5, line)}
        {block(27, 38, 26, 5, line)}
        {block(26, 77, 68, 15, c.surface1, edge)}
        {block(29, 83, 23, 4, line)}
        <View
          style={{
            position: 'absolute',
            right: '9%',
            top: '80%',
            height: '9%',
            aspectRatio: 1,
            backgroundColor: c.accent,
            borderRadius: radii.xl,
          }}
        />
        {block(75, 8, 20, 46, c.surface1, {
          ...edge,
          borderRadius: radii.md,
          boxShadow: `0 2px 5px ${c.backdrop}24`,
        })}
        {[c.statusSuccess, c.accent, c.statusWarning].map((color, i) => (
          <View
            key={color}
            style={{
              position: 'absolute',
              left: '78%',
              top: `${16 + i * 13}%`,
              width: '14%',
              height: '3%',
              flexDirection: 'row',
              justifyContent: 'space-between',
            }}
          >
            <View style={{ width: '20%', backgroundColor: color, borderRadius: radii.sm }} />
            <View style={{ width: '55%', backgroundColor: line, borderRadius: radii.sm }} />
          </View>
        ))}
      </View>
    </View>
  );
}

const modes = ['system', 'light', 'dark'] as const;
const MODE_LABELS = { system: 'modeSystem', light: 'modeLight', dark: 'modeDark' } as const;
const THEME_LABELS = { notion: 'themeNotion', paper: 'themePaper' } as const;
export function AppearancePicker({
  lightTheme,
  value,
  onChange,
}: {
  lightTheme: 'paper' | 'light';
  value: Appearance;
  onChange: (value: Appearance) => void;
}) {
  const { compact } = useLayout();
  const colors = useTheme();
  const t = useMessages();
  const day = lightTheme === 'paper' ? paper : light;

  const usingPaper =
    value === 'paper' || (value === 'system' && colors.surface0 === paper.surface0);
  const standard = usingPaper ? 'light' : value;
  return (
    <View className="gap-3">
      <Text variant="sectionTitle">{t('colorScheme')}</Text>
      <View className={compact ? 'flex-row gap-1' : 'flex-row gap-3'}>
        {modes.map((mode) => {
          const selected = value === mode || (value === 'paper' && mode === 'light');
          const label = t(MODE_LABELS[mode]);
          return (
            <PressHighlight
              key={mode}
              accessibilityLabel={label}
              accessibilityState={{ selected }}
              accessibilityCurrent={selected ? 'true' : undefined}
              onPress={() => onChange(mode === 'light' ? lightTheme : mode)}
              className="min-w-0 flex-1 gap-2 rounded-lg"
              style={{
                padding: compact ? 4 : 8,
                borderWidth: 2,
                borderColor: selected ? colors.accent : colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <View
                aria-hidden
                className="flex-row overflow-hidden rounded-md border border-border"
                style={{ height: compact ? 72 : 140 }}
              >
                {mode === 'system' ? (
                  <>
                    <Miniature colors={day} half="left" />
                    <Miniature colors={dark} half="right" />
                  </>
                ) : (
                  <Miniature colors={mode === 'dark' ? dark : day} />
                )}
              </View>
              <View className="flex-row flex-wrap items-center justify-center gap-1">
                {selected && <Check size={12} color={colors.accent} />}
                <Text variant="caption" muted={!selected}>
                  {label}
                </Text>
              </View>
            </PressHighlight>
          );
        })}
      </View>
      <View className="pt-4">
        <Text variant="sectionTitle">{t('theme')}</Text>
      </View>
      <View className="flex-row flex-wrap gap-2">
        {(
          [
            ['notion', colors.surface0 === dark.surface0 ? dark : light],
            ['paper', paper],
          ] as const
        ).map(([key, palette]) => {
          const label = t(THEME_LABELS[key]);
          const selected = (key === 'paper') === usingPaper;
          return (
            <PressHighlight
              key={key}
              accessibilityLabel={label}
              accessibilityState={{ selected }}
              accessibilityCurrent={selected ? 'true' : undefined}
              onPress={() => onChange(key === 'paper' ? 'paper' : standard)}
              hoverStyle={null}
              highlightStyle={null}
              className="flex-1 gap-2 rounded-lg border border-border p-3"
              style={{ minWidth: 116, backgroundColor: palette.surface1 }}
            >
              <View aria-hidden className="flex-row justify-center py-2">
                {[
                  palette.surface0,
                  palette.accent,
                  palette.statusSuccess,
                  palette.statusWarning,
                  palette.foreground,
                ].map((color) => (
                  <View
                    key={color}
                    style={{
                      width: compact ? 18 : 28,
                      aspectRatio: 1,
                      backgroundColor: color,
                      borderRadius: radii.xl,
                      borderColor: palette.surface1,
                      borderWidth: 2,
                      marginLeft: -4,
                    }}
                  />
                ))}
              </View>
              <View className="flex-row items-center justify-between">
                <Text variant="label" ink={palette.foreground}>
                  {label}
                </Text>
                {selected && <Check size={metrics.iconSize.sm} color={palette.accent} />}
              </View>
            </PressHighlight>
          );
        })}
      </View>
    </View>
  );
}
