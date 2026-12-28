// New file (not derived from Paseo): composer slash-command palette.

import { ScrollView, View, type ViewProps } from 'react-native';
import SquareSlash from 'lucide-react-native/icons/square-slash';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics, radii, spacing } from '../../../tokens';
import { PressHighlight } from '../controls/button';
import { Text } from '../layout';
import type { SlashCommandDefinition } from './slash-commands';

export interface ComposerSlashMenuProps {
  readonly commands: readonly SlashCommandDefinition[];
  readonly selectedIndex: number;
  readonly onSelect: (command: SlashCommandDefinition) => void;
}

const LIST_PROPS = { role: 'listbox' } as unknown as ViewProps;
const MENU_MAX_HEIGHT = 260;

function optionLabel(command: SlashCommandDefinition): string {
  return `/${command.name}. ${command.description}. Usage: ${command.usage}`;
}

function commandArguments(command: SlashCommandDefinition): string {
  const prefix = `/${command.name}`;
  const rest = command.usage.startsWith(prefix)
    ? command.usage.slice(prefix.length)
    : command.usage;
  return rest.trim();
}

export function ComposerSlashMenu({ commands, selectedIndex, onSelect }: ComposerSlashMenuProps) {
  const { controlHeight, touch } = useLayout();
  const colors = useTheme();
  if (commands.length === 0) return null;
  return (
    <View
      {...LIST_PROPS}
      accessibilityLabel="Slash commands"
      className="w-full min-w-0 overflow-hidden border border-border bg-surface0"
      style={{
        borderRadius: radii.lg,
        boxShadow: '0 4px 16px rgba(0, 0, 0, 0.12)',
      }}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        style={{ maxHeight: MENU_MAX_HEIGHT }}
        contentContainerStyle={{ paddingVertical: spacing[1] }}
      >
        {commands.map((command, index) => {
          const selected = index === selectedIndex;
          const args = commandArguments(command);
          return (
            <PressHighlight
              key={command.name}
              role="option"
              ariaSelected={selected}
              accessibilityLabel={optionLabel(command)}
              accessibilityState={{ selected }}
              onPress={() => onSelect(command)}
              className={[
                'w-full min-w-0 flex-row items-center gap-2 px-3',
                selected ? 'bg-surface2' : 'bg-transparent',
              ].join(' ')}
              style={{
                minHeight: touch ? metrics.touchTarget : Math.max(controlHeight, 36),
                paddingVertical: touch ? spacing[2] : spacing[1],
              }}
            >
              <View accessible={false}>
                <SquareSlash size={metrics.iconSize.sm} color={colors.foregroundMuted} />
              </View>
              <View className="min-w-0 flex-1 flex-row items-center gap-2 overflow-hidden">
                <Text variant="label" numberOfLines={1}>
                  {`/${command.name}`}
                </Text>
                {args.length > 0 ? (
                  <Text variant="label" muted numberOfLines={1}>
                    {args}
                  </Text>
                ) : null}
                <View className="min-w-0 flex-1 overflow-hidden">
                  <Text variant="caption" muted numberOfLines={1}>
                    {command.description}
                  </Text>
                </View>
              </View>
            </PressHighlight>
          );
        })}
      </ScrollView>
    </View>
  );
}
