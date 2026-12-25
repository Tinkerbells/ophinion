// New file (not derived from Paseo): Expo Router shell frame, sidebar, shortcuts and destinations.

import { useEffect, useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import { Slot, usePathname, useRouter } from 'expo-router';
import {
  ShellFrame,
  ShellSidebar,
  useLayout,
  type SearchInputHandle,
  type ShellSidebarDestination,
} from '@ophinion/ui';

import { useShellModel } from './context';
import { SessionContext } from './session-context';

const ROUTE_DESTINATIONS = [
  { id: 'sessions', label: 'Session workspace', href: '/', order: 0 },
  { id: 'practice', label: 'Practice', href: '/practice', order: 1 },
  { id: 'reading', label: 'Reading', href: '/settings/reading', order: 2 },
  { id: 'models', label: 'Models', href: '/settings/models', order: 3 },
  { id: 'graph', label: 'Graph', href: '/graph', order: 4 },
  { id: 'placement', label: 'Placement', href: '/placement', order: 5 },
] as const;

function isEditableTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function focusWorkspace(): void {
  if (typeof document === 'undefined') return;
  requestAnimationFrame(() => {
    const main = document.querySelector<HTMLElement>('[role="main"]');
    if (!main || main.contains(document.activeElement)) return;
    if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
    main.focus({ preventScroll: true });
  });
}

export const AppShell = observer(function AppShell() {
  const model = useShellModel();
  const router = useRouter();
  const pathname = usePathname();
  const layout = useLayout();
  const searchInputRef = useRef<SearchInputHandle | null>(null);
  const [searchFocusRequest, setSearchFocusRequest] = useState(0);
  const previousPathnameRef = useRef<string | null>(null);

  useEffect(() => {
    void model.loadSessions();
  }, [model]);

  useEffect(() => {
    for (const destination of ROUTE_DESTINATIONS) {
      model.registerDestination({
        id: destination.id,
        label: destination.label,
        href: destination.href,
        order: destination.order,
        screen: null,
        context: destination.id === 'sessions' ? <SessionContext /> : undefined,
      });
    }
    return () => {
      for (const destination of ROUTE_DESTINATIONS) model.removeDestination(destination.id);
    };
  }, [model]);

  useEffect(() => {
    const exact = model.destinations.find((destination) => destination.href === pathname);
    model.selectDestination(exact?.id ?? 'sessions');
  }, [model, pathname]);

  useEffect(() => {
    const previousPathname = previousPathnameRef.current;
    previousPathnameRef.current = pathname;
    if (previousPathname === null || previousPathname === pathname) return;
    focusWorkspace();
  }, [pathname]);

  useEffect(() => {
    if (searchFocusRequest === 0) return undefined;
    const frame = requestAnimationFrame(() => {
      if (model.sidebarOpen) searchInputRef.current?.focus();
      setSearchFocusRequest(0);
    });
    return () => cancelAnimationFrame(frame);
  }, [model, model.sidebarOpen, searchFocusRequest]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || isEditableTarget(event.target)) return;
      if (
        typeof document !== 'undefined' &&
        document.querySelector('dialog[open], [role="dialog"], [role="listbox"]') !== null
      ) {
        return;
      }
      const primary = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (primary && !event.altKey && !event.shiftKey && key === 'b') {
        event.preventDefault();
        model.toggleSidebar();
        return;
      }
      if (
        (primary && !event.altKey && !event.shiftKey && key === 'k') ||
        (!primary && !event.altKey && !event.shiftKey && key === '/')
      ) {
        event.preventDefault();
        model.setSidebarOpen(true);
        setSearchFocusRequest((current) => current + 1);
        return;
      }
      if (primary && event.shiftKey && !event.altKey && key === 'o') {
        event.preventDefault();
        startNewSession();
        return;
      }
      if (primary && event.shiftKey && !event.altKey && key === 'm') {
        event.preventDefault();
        model.requestModelSelection();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('keydown', handleKeyDown);
      }
    };
  }, [model, router, layout.compact]);

  function closeSidebarOnCompact(): void {
    if (layout.compact) model.setSidebarOpen(false);
  }

  function startNewSession(): void {
    model.selectDestination('sessions');
    const id = model.newSession();
    closeSidebarOnCompact();
    router.navigate(`/sessions/${id}`);
    focusWorkspace();
  }

  function navigate(destinationId: string, href?: string): void {
    model.selectDestination(destinationId);
    closeSidebarOnCompact();
    if (href) router.navigate(href);
    focusWorkspace();
  }

  const destinations: readonly ShellSidebarDestination[] = model.destinations.map(
    (destination) => ({
      id: destination.id,
      label: destination.label,
      selected: model.selectedDestinationId === destination.id,
      icon: destination.icon,
      onPress: () => navigate(destination.id, destination.href),
    }),
  );

  return (
    <ShellFrame
      sidebarOpen={model.sidebarOpen}
      contextRequested={model.contextRequested}
      sidebar={
        <ShellSidebar
          sessions={model.sidebarSessions}
          activeSessionId={model.activeSessionId}
          onSelectSession={(id) => {
            closeSidebarOnCompact();
            model.selectDestination('sessions');
            void model.selectSession(id);
            router.navigate(`/sessions/${id}`);
            focusWorkspace();
          }}
          onNewSession={startNewSession}
          searchValue={model.search}
          onSearchChange={(value) => model.setSearch(value)}
          status={model.sessionsStatus === 'idle' ? 'loading' : model.sessionsStatus}
          onRetry={() => void model.loadSessions()}
          destinations={destinations}
          searchInputRef={searchInputRef}
        />
      }
      context={model.selectedDestination?.context ?? null}
      onCloseSidebar={() => model.setSidebarOpen(false)}
      onCloseContext={() => model.closeContext()}
    >
      {model.selectedDestination?.screen ?? <Slot />}
    </ShellFrame>
  );
});
