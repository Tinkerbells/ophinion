// New file (not derived from Paseo): trusted presentation block shown in the transcript.

import { View } from 'react-native';

import { StatusBadge } from '../feedback';
import { Section, Stack, Text } from '../layout';
import { MarkdownRenderer } from '../markdown';
import { TUTOR_PRESENT_TITLES, WITH_ASSISTANCE_LABEL } from './copy';
import type { TutorPresentCardProps } from './types';

function PresentBody({ effect }: Pick<TutorPresentCardProps, 'effect'>) {
  const text = effect.text.trim();
  const question = effect.question?.trim() ?? '';
  const example = effect.example?.trim() ?? '';
  const primary = text.length > 0 ? text : question;
  const showQuestion = question.length > 0 && question !== primary;
  const showExample = example.length > 0 && example !== primary;
  return (
    <Stack gap={3}>
      {primary.length > 0 ? <MarkdownRenderer text={primary} /> : null}
      {showExample ? (
        <Section title="Example">
          <MarkdownRenderer text={example} />
        </Section>
      ) : null}
      {showQuestion ? (
        <Section title="Question">
          <MarkdownRenderer text={question} />
        </Section>
      ) : null}
    </Stack>
  );
}

function PresentHeader({ effect }: Pick<TutorPresentCardProps, 'effect'>) {
  const title = TUTOR_PRESENT_TITLES[effect.mode];
  return (
    <Stack gap={2}>
      <Text variant="title">{title}</Text>
      {effect.assisted ? (
        <View className="flex-row flex-wrap gap-2">
          <StatusBadge label={WITH_ASSISTANCE_LABEL} tone="warning" />
        </View>
      ) : null}
    </Stack>
  );
}

export function TutorPresentCard({ effect, hideBody = false }: TutorPresentCardProps) {
  const title = TUTOR_PRESENT_TITLES[effect.mode];
  return (
    <View
      role="article"
      accessibilityLabel={title}
      className="w-full min-w-0 gap-3 rounded-xl border border-border bg-surface1 p-4"
    >
      <PresentHeader effect={effect} />
      {hideBody ? null : <PresentBody effect={effect} />}
    </View>
  );
}
