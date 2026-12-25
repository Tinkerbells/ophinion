import { renderStory } from '@storylite/renderer-react/client';
import type { StoryLiteClientRenderer, StoryLiteStoryDefinition } from '@storylite/storylite';

const renderInFrame: StoryLiteClientRenderer = async (story, args, context) => {
  // StoryLite supplies the selected module path at runtime.
  const module: Record<string, StoryLiteStoryDefinition> = await import(
    /* @vite-ignore */ `/${story.importPath}`
  );
  const definition = module[story.exportName];
  if (!definition?.render) throw new Error(`Missing render function for ${story.id}`);
  return renderStory({ ...story, render: definition.render }, args, context);
};

Object.assign(window, { renderInFrame });
