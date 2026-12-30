import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ThemeSurface } from '../../../theme';
import { Text } from '../layout';

export function ControlHint({ anchor, text }: { anchor: unknown; text: string }) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (!(anchor instanceof Element)) return;
    const timer = setTimeout(() => setRect(anchor.getBoundingClientRect()), 400);
    function hide() {
      clearTimeout(timer);
      setRect(null);
    }
    function dismiss(event: KeyboardEvent) {
      if (event.key === 'Escape') hide();
    }
    window.addEventListener('keydown', dismiss);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', dismiss);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [anchor]);
  if (!rect || !(anchor instanceof Element)) return null;
  const width = Math.min(280, window.innerWidth - 24);
  const left = Math.max(
    12,
    Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 12),
  );
  const position =
    rect.top > window.innerHeight / 2
      ? { bottom: window.innerHeight - rect.top + 6 }
      : { top: rect.bottom + 6 };
  return createPortal(
    <div
      role="tooltip"
      style={{
        position: 'fixed',
        ...position,
        left,
        width,
        display: 'flex',
        justifyContent: 'center',
        pointerEvents: 'none',
        zIndex: 10000,
      }}
    >
      <ThemeSurface className="min-w-0 max-w-full rounded-md border border-borderControl bg-surface1 px-3 py-2">
        <Text variant="caption">{text}</Text>
      </ThemeSurface>
    </div>,
    anchor.closest('dialog') ?? document.body,
  );
}
