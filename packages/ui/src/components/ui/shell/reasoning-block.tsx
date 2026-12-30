// New file (not derived from Paseo or T3 Code): reasoning block composed from the shared
// disclosure primitive, Markdown renderer and semantic text tokens.

import { useMessages } from '../../../messages';
import { Disclosure } from '../controls/disclosure';
import { MarkdownRenderer } from '../markdown';
import { useRevealedText } from './use-revealed-text';

export interface ReasoningBlockProps {
  readonly messageId: string;
  readonly reasoning: string;
  /** True while the provider is still producing this reasoning segment. */
  readonly streaming: boolean;
  readonly expanded: boolean;
  readonly onToggle: (messageId: string) => void;
}

/**
 * Collapsible reasoning disclosure for an assistant turn. Absent reasoning renders nothing;
 * answer text, copy and conversation history stay separate from this block.
 */
export function ReasoningBlock({
  messageId,
  reasoning,
  streaming,
  expanded,
  onToggle,
}: ReasoningBlockProps) {
  const t = useMessages();
  const revealed = useRevealedText(reasoning, streaming ? 'streaming' : 'complete');
  if (reasoning.trim().length === 0) return null;

  return (
    <Disclosure
      label={streaming ? t('thinking') : t('reasoning')}
      statusLabel={streaming ? t('reasoningInProgress') : t('reasoningComplete')}
      active={streaming}
      expanded={expanded}
      onToggle={() => onToggle(messageId)}
      testID={`reasoning-${messageId}`}
    >
      <MarkdownRenderer text={revealed} streaming={streaming} compact muted />
    </Disclosure>
  );
}
