import { renderStory as renderReact } from '@storylite/renderer-react/client';
import type { StoryLiteClientRenderer } from '@storylite/storylite';

// RN Web installs styles, Dimensions and portal listeners once per window. StoryLite
// rewrites the document on every control change, so give each render a fresh realm.
export const renderStory: StoryLiteClientRenderer = async (story, args, context) => {
  const frame = context.window.frameElement;
  if (!(frame instanceof HTMLIFrameElement)) return renderReact(story, args, context);

  const script = context.document.createElement('script');
  script.type = 'module';
  script.src = new URL('./frame.ts', import.meta.url).href;
  if (!context.canvas.isConnected)
    throw new Error('The preview was replaced. Select the story again.');
  const html = context.document.documentElement.outerHTML.replace(
    '</head>',
    `${script.outerHTML}</head>`,
  );
  const loaded = new Promise<void>((resolve) => {
    frame.addEventListener('load', () => resolve(), { once: true });
  });
  frame.srcdoc = `<!doctype html>${html}`;
  await loaded;
  const target = frame.contentWindow as
    (Window & { renderInFrame?: StoryLiteClientRenderer }) | null;
  const canvas = target?.document.getElementById(context.canvas.id);
  if (!target?.renderInFrame || !canvas)
    throw new Error('Could not load the story frame. Reload the preview.');
  // Zoom the browsing context, not its body: Dimensions must see the scaled viewport.
  const body = target.document.body;
  const syncZoom = () => {
    frame.style.zoom = body.style.zoom;
  };
  syncZoom();
  const observer = new MutationObserver(syncZoom);
  observer.observe(body, { attributes: true, attributeFilter: ['style'] });
  const mounted = await target.renderInFrame(story, args, {
    ...context,
    window: target,
    document: target.document,
    canvas,
  });
  return {
    cleanup() {
      observer.disconnect();
      return mounted.cleanup();
    },
  };
};
