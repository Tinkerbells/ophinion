// New Ophinion story: browser inspection and acceptance surface for the shared Markdown renderer.

import { useState } from 'react';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import {
  AssistantSelectionCopySurface,
  Button,
  Inline,
  LayoutProvider,
  MarkdownRenderer,
  Pane,
  ThemeProvider,
  type Appearance,
} from '@ophinion/ui';
import { View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { StoryPreview } from './StoryPreview';

const FORMATTING = `# Rendering check

Use **bold text** and \`inline code\` with [a link](https://example.com/docs).

1. First step
   - Nested bullet
2. Second step

- [x] Done task
- [ ] Open task

> [!TIP]
> Helpful callout

> Quoted paragraph with \`const x = 1;\`
>
> \`\`\`js
> const inQuote = true;
> \`\`\`

| Concept | Mastery |
| --- | --- |
| Retrieval | Strong |
| Spacing | Growing |

Bare autolink: https://example.com/auto

Recognized path docs/guide.md stays readable.

Footnote reference[^1].

![Preview image](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=)

[^1]: Footnote text.

Unknown directive ::field{required} stays readable and malformed **emphasis stays literal.
`;

const CODE_MATH_DIAGRAM = `\`\`\`typescript
const answer: number = 42;
function square(value: number): number {
  return value * value;
}
\`\`\`

\`\`\`unknown-lang
plain source stays readable
\`\`\`

Inline math $x^2$ and display math:

$$
\\sum_i x_i
$$

Shell variable $PATH and price $9.99 stay literal.

\`\`\`mermaid
graph TD
  A[Goal] --> B[Concepts] --> C[Practice]
\`\`\`

\`\`\`mermaid
not a valid diagram :::
\`\`\`
`;

const LARGE_DOCUMENT = `# Appearance check

Paragraph with **emphasis** and \`inline code\`.

| Column | Value |
| --- | --- |
| One | 1 |

\`\`\`typescript
const themed = true;
\`\`\`
`;

const WIDE_TABLE = `| Concept | First review | Second review | Third review | Fourth review | Mastery |
| --- | --- | --- | --- | --- | --- |
| Retrieval practice and spacing | Strong | Growing | Stable | Reviewing | Confident |
| Interleaved problem solving | New | Practising | Stable | Strong | Growing |
`;

const SECURITY = `[unsafe](javascript:alert(1)) and [file](file:///tmp/secret).

<script>window.__markdownExecuted = true</script>

<img src="x" onerror="window.__markdownExecuted = true">

[relative file](docs/guide.md)

![Restricted image](./missing.png)

![Broken image](data:image/png;base64,AAAA)
`;

function MarkdownDemo({
  text,
  destinations = 'host',
  compact = false,
  muted = false,
  appearance = 'light',
}: {
  readonly text: string;
  readonly destinations?: 'host' | 'https';
  readonly compact?: boolean;
  readonly muted?: boolean;
  readonly appearance?: 'light' | 'dark' | 'paper' | 'system';
}) {
  return (
    <StoryPreview appearance={appearance}>
      <Pane padding={4} fill={false}>
        <AssistantSelectionCopySurface>
          <View testID="message-answer-story">
            <MarkdownRenderer
              text={text}
              destinations={destinations}
              compact={compact}
              muted={muted}
            />
          </View>
        </AssistantSelectionCopySurface>
      </Pane>
    </StoryPreview>
  );
}

function LiveAppearanceDemo() {
  const [appearance, setAppearance] = useState<Appearance>('light');
  return (
    <SafeAreaProvider>
      <LayoutProvider>
        <ThemeProvider appearance={appearance}>
          <Pane padding={4} fill={false}>
            <Inline gap={2}>
              <Button
                onPress={() => setAppearance((current) => (current === 'light' ? 'dark' : 'light'))}
              >
                Switch appearance
              </Button>
            </Inline>
            <AssistantSelectionCopySurface>
              <View testID="message-answer-live-appearance">
                <MarkdownRenderer text={LARGE_DOCUMENT} />
              </View>
            </AssistantSelectionCopySurface>
          </Pane>
        </ThemeProvider>
      </LayoutProvider>
    </SafeAreaProvider>
  );
}

const meta = {
  title: 'Components/Markdown',
  component: MarkdownDemo,
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta;

export default meta;

type Story = StoryLiteStoryDefinition;

export const Formatting: Story = { render: () => <MarkdownDemo text={FORMATTING} /> };

export const CodeMathDiagram: Story = {
  render: () => <MarkdownDemo text={CODE_MATH_DIAGRAM} />,
};

export const RestrictedDestinations: Story = {
  render: () => <MarkdownDemo text={SECURITY} destinations="https" />,
};

export const WideTable: Story = {
  render: () => <MarkdownDemo text={WIDE_TABLE} />,
};

export const LiveAppearance: Story = {
  render: () => <LiveAppearanceDemo />,
};

export const CompactMuted: Story = {
  render: () => <MarkdownDemo text={FORMATTING} compact muted />,
};

export const Empty: Story = { render: () => <MarkdownDemo text={'   \n\t  '} /> };
