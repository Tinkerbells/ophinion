import { observer } from 'mobx-react-lite';
import { useReadingModel } from '../reading/provider';
import { useRef, useState, type ReactNode } from 'react';
import { Navigator, useRouter } from 'expo-router';
import Palette from 'lucide-react-native/icons/palette';
import Bot from 'lucide-react-native/icons/bot';
import BookOpen from 'lucide-react-native/icons/book-open';
import ChevronRight from 'lucide-react-native/icons/chevron-right';
import ArrowLeft from 'lucide-react-native/icons/arrow-left';
import {
  AdaptiveModalSheet,
  IconButton,
  Inline,
  Pane,
  PressRow,
  SearchField,
  Stack,
  Text,
  useLayout,
  useMessages,
  useTheme,
} from '@ophinion/ui';
import { metrics } from '@ophinion/ui/tokens';
import { ReadingEditor } from '../reading/reading-screen';
import { ModelSettingsScreen } from './model-settings-screen';
import { LanguageSettings } from './language-provider';

const sections = [
  {
    name: 'models',
    label: 'Models',
    icon: Bot,
    keywords: 'providers connection default route chat daemon',
  },
  {
    name: 'appearance',
    label: 'Appearance',
    icon: Palette,
    keywords: 'theme color scheme typography font size prompt mono',
  },
  { name: 'reading', label: 'Reading', icon: BookOpen, keywords: 'text size sample' },
] as const;

export function SettingsIndex() {
  const { compact } = useLayout();
  return compact ? (
    <Pane scroll padding={4}>
      <SettingsNavigation />
    </Pane>
  ) : (
    <ModelSettingsScreen />
  );
}

function SettingsNavigation({ active }: { active?: string }) {
  const colors = useTheme();
  const router = useRouter();
  const [query, setQuery] = useState('');
  const t = useMessages();
  const search = query.trim().toLowerCase();
  const showLanguage = (t('language') + ' language locale').toLowerCase().includes(search);
  const matches = sections.filter((item) =>
    [t(item.name), item.label, item.keywords].join(' ').toLowerCase().includes(search),
  );
  return (
    <Pane fill={false} padding={3}>
      <Stack gap={4}>
        <SearchField
          label={t('searchSettings')}
          compactLabel
          placeholder={t('search')}
          value={query}
          onChangeText={setQuery}
        />
        <Stack gap={1}>
          {matches.map(({ name, icon: Icon }) => (
            <PressRow
              key={name}
              label={t(name)}
              wrap
              navigation
              selected={active === name}
              icon={
                <Icon
                  size={metrics.iconSize.sm}
                  color={active === name ? colors.accent : colors.foregroundMuted}
                />
              }
              trailing={
                !active && (
                  <ChevronRight size={metrics.iconSize.sm} color={colors.foregroundMuted} />
                )
              }
              onPress={() => {
                if (active === name) return;
                const href = `/settings/${name}`;
                if (active) router.replace(href);
                else router.push(href);
              }}
            />
          ))}
          {showLanguage && <LanguageSettings />}
          {matches.length === 0 && !showLanguage && (
            <Text variant="label" muted>
              {t('noSettings')}
            </Text>
          )}
        </Stack>
      </Stack>
    </Pane>
  );
}

const SettingsFrame = observer(function SettingsFrame({
  route,
  children,
}: {
  route: string;
  children: ReactNode;
}) {
  const { compact } = useLayout();
  const router = useRouter();
  // Mounting a new parent dialog over an active editor would steal its focus.
  const presentation = useRef(compact);
  if (!useReadingModel().draft) presentation.current = compact;
  const { state } = Navigator.useContext();
  const fromIndex = state.routes[state.index - 1]?.name === 'settings/index';
  const colors = useTheme();
  const section = sections.find((item) => route === `settings/${item.name}`);
  const current = section ?? sections[0];
  const t = useMessages();
  function close() {
    if (fromIndex && !compact && state.index === 1) router.dismissTo('/');
    else if (fromIndex && !compact) router.dismiss(2);
    else if (router.canGoBack()) router.back();
    else router.replace('/');
  }
  return (
    <>
      {presentation.current ? (
        <Stack gap={0} fill>
          <Pane padding={2} fill={false}>
            <Inline>
              <IconButton
                label={t(section ? 'backSettings' : 'closeSettings')}
                icon={<ArrowLeft size={metrics.iconSize.md} color={colors.foreground} />}
                onPress={section && !fromIndex ? () => router.replace('/settings') : close}
              />
              <Text variant="sectionTitle" focusOnMount key={route}>
                {section ? t(section.name) : t('settings')}
              </Text>
            </Inline>
          </Pane>
          {children}
        </Stack>
      ) : (
        <AdaptiveModalSheet
          open
          title={`${t('settings')} / ${t(current.name)}`}
          sidebar={<SettingsNavigation active={current.name} />}
          onClose={close}
        >
          {children}
        </AdaptiveModalSheet>
      )}
      <ReadingEditor />
    </>
  );
});

/** Keep the actual originating route mounted under a wide settings dialog. */
export function ShellRoutes() {
  const { state, descriptors, NavigationContent } = Navigator.useContext();
  const { compact } = useLayout();
  const current = state.routes[state.index]!;
  const settings = current.name.startsWith('settings/');
  const previous =
    settings && !compact
      ? state.routes.findLast(
          (route, index) => index < state.index && !route.name.startsWith('settings/'),
        )
      : current;
  return (
    <NavigationContent>
      {(!settings || !compact) && previous ? descriptors[previous.key]?.render() : null}
      {settings ? (
        <SettingsFrame route={current.name}>{descriptors[current.key]?.render()}</SettingsFrame>
      ) : null}
    </NavigationContent>
  );
}
