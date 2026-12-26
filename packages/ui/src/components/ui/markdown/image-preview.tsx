// New Ophinion module: shared attachment preview overlay for allowed Markdown images.

import { Image } from 'react-native';

import { Stack, Text } from '../layout';
import { AdaptiveModalSheet } from '../overlays';

export interface MarkdownImagePreviewProps {
  readonly source: { readonly uri: string; readonly alt: string } | null;
  readonly onClose: () => void;
}

export function MarkdownImagePreview({ source, onClose }: MarkdownImagePreviewProps) {
  return (
    <AdaptiveModalSheet
      open={source !== null}
      title={source?.alt.trim() || 'Image preview'}
      onClose={onClose}
    >
      <Stack gap={3}>
        {source ? (
          <Image
            source={{ uri: source.uri }}
            accessibilityLabel={source.alt || 'Image preview'}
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
