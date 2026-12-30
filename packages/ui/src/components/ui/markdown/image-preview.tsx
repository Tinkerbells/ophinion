// New Ophinion module: shared attachment preview overlay for allowed Markdown images.

import { Image } from 'react-native';

import { useMessages } from '../../../messages';
import { Stack, Text } from '../layout';
import { AdaptiveModalSheet } from '../overlays';

export interface MarkdownImagePreviewProps {
  readonly source: { readonly uri: string; readonly alt: string } | null;
  readonly onClose: () => void;
}

export function MarkdownImagePreview({ source, onClose }: MarkdownImagePreviewProps) {
  const t = useMessages();
  const fallback = t('imagePreview');
  return (
    <AdaptiveModalSheet
      open={source !== null}
      title={source?.alt.trim() || fallback}
      onClose={onClose}
    >
      <Stack gap={3}>
        {source ? (
          <Image
            source={{ uri: source.uri }}
            accessibilityLabel={source.alt || fallback}
            resizeMode="contain"
            style={{ width: '100%', minHeight: 160, maxHeight: 520 }}
          />
        ) : null}
        {source?.alt ? (
          <Text variant="caption" muted>
            {source.alt}
          </Text>
        ) : null}
      </Stack>
    </AdaptiveModalSheet>
  );
}
