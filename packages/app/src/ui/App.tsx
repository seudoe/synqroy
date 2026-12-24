import { LockedDialog } from './LockedDialog.js';
import { WelcomeGate } from './WelcomeGate.js';
import { CaptureTextDialog } from './CaptureTextDialog.js';
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { CommandPalette, AppShell, StatusBar, ToastRegion, type StatusItem } from '@synqroy/ui-kit';
import { t } from './i18n.js';
import { api } from './api.js';
import { notify, toasts, undo } from './actions.js';
import {
  pressed,
  setShortcutOverrides,
  shortcutOverrides,
  commandFor,
  COMMANDS,
  paletteCommands,
} from './commands.js';
import { NotificationCentre } from './NotificationCentre.js';
import { useGcalToasts } from './GcalToasts.js';
import { useGmailToasts } from './GmailToasts.js';
import { FirstRun } from './FirstRun.js';
import { QuickAdd } from './QuickAdd.js';
import { pickPackage } from './installFlow.js';
import { goCalendar, openSettings, revealView } from './layoutActions.js';
import { useLayout } from './layoutSync.js';
import { ActivityHost, PanelHost, SidebarHost } from './workbench.js';
import {
  ExtensionPrompts,
  runExtensionCommand,
  useExtensionEvents,
  useExtensionUi,
} from './extensionUi.js';
import { AppTitleBar, MainView, useMainTitle, useTabUpkeep } from './MainTabs.js';
import { persistable, useUi, type PersistedUi, type UiState } from './store.js';
import { requestNewItem } from './newItem.js';
import { devHostProfile, installRequested } from './launch.js';
import {
  keys,
  queryClient,
  useChangeEvents,
  useDirectories,
  useItemRows,
  useProfile,
  useSettings,
} from './queries.js';
import { useViewer } from './viewer.js';
import { eventFocus, eventParam } from './eventFocus.js';

/** `rgb(r, g, b)` / `rgba(...)` → `#rrggbb`; anything else falls back (Electron wants hex). */
function cssToHex(css: string, fallback: string): string {
  const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(css);
  if (m === null) return fallback;
  return `#${[m[1], m[2], m[3]].map((x) => Number(x).toString(16).padStart(2, '0')).join('')}`;
}

/** Restores the saved layout once, then saves changes (debounced) back through `settings`. */
/** The saved tabs, plus any opened before the settings arrived (an install, a notification). */
function restoredTabs(saved: PersistedUi | undefined): Partial<UiState> {
  const { tabs, page } = useUi.getState();
  const kept = saved?.tabs ?? [];
  return {
    tabs: [...kept, ...tabs.filter((x) => !kept.some((k) => k.page === x.page))],
    page: page === 'calendar' ? (saved?.page ?? page) : page,
  };
}

function usePersistedUi(): void {
  const settings = useSettings().data;
  const dirs = useDirectories().data;
  const hydrated = useUi((s) => s.hydrated);
  useEffect(() => {
    if (hydrated || settings === undefined || dirs === undefined) return;
    const saved = settings['ui.state'] as PersistedUi | undefined;
    const known = new Set(dirs.map((d) => String(d.id)));
    const off = new Set(saved?.unchecked ?? []);
    const checked = new Set([...known].filter((id) => !off.has(id)));
    useUi.getState().set({
      ...(saved === undefined
        ? {}
        : {
            sidebar: saved.sidebar,
            ...(saved.panel === undefined ? {} : { panel: saved.panel }),
            ...(saved.panelPosition === undefined ? {} : { panelPosition: saved.panelPosition }),
            ...(saved.open === undefined ? {} : { open: saved.open }),
            collapsedViews: new Set(saved.collapsedViews ?? []),
            view: saved.view,
            nDays: saved.nDays,
            expanded: new Set(saved.expanded),
            sectionHeights: saved.sectionHeights ?? {},
          }),
      ...restoredTabs(saved),
      checked,
      hydrated: true,
    });
  }, [hydrated, settings, dirs]);

  const timer = useRef<number | undefined>(undefined);
  useEffect(
    () =>
      useUi.subscribe((state, prev) => {
        if (!state.hydrated) return;
        const watched: (keyof UiState)[] = [
          'page',
          'tabs',
          'open',
          'sidebar',
          'panel',
          'panelPosition',
          'collapsedViews',
          'view',
          'nDays',
          'checked',
          'expanded',
          'sectionHeights',
        ];
        if (watched.every((k) => state[k] === prev[k])) return;
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => {
          void api.settings.set({
            key: 'ui.state',
            value: persistable(
              useUi.getState(),
              (queryClient.getQueryData<readonly { id: string }[]>(keys.directories) ?? []).map(
                (d) => d.id,
              ),
            ),
          });
        }, 500);
      }),
    [],
  );
}

/**
 * A link like `/user/<name>/calendar?event=<id>` opens that event on its day, with its details
 * showing. The web app may still be pulling the calendar, so this waits for the event to arrive.
 */
function useEventFromLink(zone: string): void {
  const rows = useItemRows().data;
  const hydrated = useUi((s) => s.hydrated);
  const wanted = useRef<string | null | undefined>(undefined);
  wanted.current ??= eventParam(window.location.search);
  useEffect(() => {
    const id = wanted.current;
    if (id === null || id === undefined || !hydrated || rows === undefined) return;
    const found = eventFocus(rows, id, zone);
    if (!found.found) return;
    wanted.current = null;
    goCalendar();
    useUi.getState().select(id);
    if (found.day !== undefined) useUi.getState().set({ date: found.day });
    const url = new URL(window.location.href);
    url.searchParams.delete('event');
    window.history.replaceState(null, '', url);
  }, [rows, hydrated, zone]);
}

/** A directory the viewer has never seen starts visible (its checkbox is on). */
function useAutoCheckNewDirectories(): void {
  const dirs = useDirectories().data;
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (dirs === undefined || !useUi.getState().hydrated) return;
    const ids = dirs.map((d) => String(d.id));
    const prev = known.current;
    known.current = new Set(ids);
    if (prev === null) return;
    const fresh = ids.filter((id) => !prev.has(id));
    const checked = useUi.getState().checked;
    if (fresh.length > 0 && checked !== null)
      useUi.getState().set({ checked: new Set([...checked, ...fresh]) });
  }, [dirs]);
  const hydrated = useUi((s) => s.hydrated);
  useEffect(() => {
    if (hydrated && dirs !== undefined && known.current === null)
      known.current = new Set(dirs.map((d) => String(d.id)));
  }, [hydrated, dirs]);
}

export function App(): ReactNode {
  useChangeEvents();
  useExtensionEvents();
  useGcalToasts();
  useGmailToasts();
  const extensions = useExtensionUi();
  useTabUpkeep();
  const mainTitle = useMainTitle();
  usePersistedUi();
  useLayout();
  useAutoCheckNewDirectories();
  useEffect(() => {
    // `synqroy install` opens straight on the installer.
    if (!installRequested) return;
    revealView('extensions');
    pickPackage('startup');
  }, []);
  const ui = useUi();
  const viewer = useViewer();
  useEventFromLink(viewer.zone);
  const profile = useProfile().data;
  const dirs = useDirectories().data;

  useEffect(() => {
    const mac = api.platform === 'darwin';
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      const palette =
        (mac ? e.metaKey : e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k'
          ? 'commands'
          : (mac ? e.metaKey : e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'p'
            ? 'commands'
            : undefined;
      if (palette !== undefined) {
        e.preventDefault();
        useUi.getState().set({ paletteOpen: true, paletteMode: palette });
        return;
      }
      const cmd = commandFor(e, mac);
      if (cmd !== undefined) {
        e.preventDefault();
        cmd.run({ zone: viewer.zone });
        return;
      }
      // Suggested keys from extensions never override the app's own, and need a modifier.
      const bound = extensions.keybindings.find((k) => pressed(e, k.key, mac));
      if (bound !== undefined) {
        e.preventDefault();
        runExtensionCommand(bound.extensionId, bound.command);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [viewer.zone, extensions.keybindings]);

  useEffect(
    () =>
      api.onEvent((e) => {
        if (e.type === 'quick-add') useUi.getState().set({ quickAddOpen: true });
        if (e.type === 'new-item') requestNewItem();
        if (e.type === 'notification') useUi.getState().set({ centreOpen: true });
        if (e.type === 'navigate' && e.payload === 'synqroy://settings/account') openSettings();
        if (e.type === 'navigate' && e.payload === 'synqroy://view/gcal') revealView('gcal');
        if (e.type === 'navigate' && e.payload === 'synqroy://view/gmail') revealView('gmail');
        if (e.type === 'update-ready' && typeof e.payload === 'string')
          notify({ title: e.payload });
        if (e.type === 'open-item' && typeof e.payload === 'string') {
          goCalendar();
          useUi.getState().select(e.payload);
        }
      }),
    [],
  );

  const allSettings = useSettings().data;
  useEffect(() => {
    setShortcutOverrides(shortcutOverrides(allSettings ?? {}));
  }, [allSettings]);

  // Keep the native title bar and window background in step with the app theme.
  useEffect(() => {
    const sync = (): void => {
      const cs = getComputedStyle(document.body);
      const forced = document.documentElement.dataset.theme;
      const dark =
        forced === undefined
          ? window.matchMedia('(prefers-color-scheme: dark)').matches
          : forced === 'dark';
      void api.window.setTheme({
        background: cssToHex(cs.backgroundColor, dark ? '#101524' : '#ffffff'),
        foreground: cssToHex(cs.color, dark ? '#e6e8eb' : '#1f2328'),
        dark,
      });
    };
    const id = window.requestAnimationFrame(sync);
    return () => {
      window.cancelAnimationFrame(id);
    };
  }, [viewer.theme]);

  const appVersion = profile?.appVersion;
  const status = useMemo((): StatusItem[] => {
    const items: StatusItem[] = [
      { id: 'zone', text: viewer.zone, icon: 'clock', align: 'end', priority: 5 },
      {
        id: 'bell',
        text: t('status.notifications'),
        icon: 'bell',
        align: 'end',
        priority: 4,
        onPress: () => {
          useUi.getState().set({ centreOpen: true });
        },
      },
      {
        id: 'undo',
        text: t('status.undo'),
        icon: 'undo',
        align: 'end',
        priority: 3,
        onPress: () => void undo(),
      },
    ];
    if (appVersion !== undefined)
      items.unshift({
        id: 'version',
        text: `v${appVersion}`,
        tooltip: t('status.versionTooltip', { version: appVersion }),
        align: 'start',
        priority: 10,
      });
    if (profile?.safeMode === true)
      items.unshift({
        id: 'safe',
        text: t('status.safeMode'),
        icon: 'triangle-alert',
        align: 'start',
        priority: 20,
      });
    for (const p of extensions.progress) {
      items.push({
        id: `progress/${p.extensionId}/${p.id}`,
        text: p.text,
        icon: 'loader',
        align: 'end',
        priority: 5,
      });
    }
    for (const s of extensions.statusItems) {
      const command = s.command;
      items.push({
        id: `${s.extensionId}/${s.id}`,
        text: s.text,
        tooltip: s.tooltip,
        align: 'end',
        priority: 1,
        ...(command === null
          ? {}
          : {
              onPress: () => {
                runExtensionCommand(s.extensionId, command);
              },
            }),
      });
    }
    return items;
  }, [viewer.zone, profile?.safeMode, appVersion, extensions.statusItems, extensions.progress]);

  return (
    <>
      <AppShell
        titleBar={<AppTitleBar devProfile={devHostProfile} />}
        activityBar={<ActivityHost />}
        sidebar={dirs === undefined ? null : <SidebarHost viewer={viewer} />}
        panel={<PanelHost viewer={viewer} />}
        statusBar={<StatusBar items={status} />}
        sidebarState={ui.sidebar}
        onSidebarStateChange={(s) => {
          useUi.getState().set({ sidebar: s });
        }}
        panelState={ui.panel}
        panelPosition={ui.panelPosition}
        onPanelStateChange={(s) => {
          useUi.getState().set({ panel: s });
        }}
        focusMode={ui.focusMode}
        mainLabel={mainTitle}
      >
        <MainView viewer={viewer} />
      </AppShell>
      <QuickAdd viewer={viewer} />
      <LockedDialog />
      <WelcomeGate />
      <NotificationCentre />
      <CaptureTextDialog />
      <FirstRun />
      <ExtensionPrompts />
      <CommandPalette
        isOpen={ui.paletteOpen}
        onOpenChange={(o) => {
          useUi.getState().set({ paletteOpen: o });
        }}
        initialValue=">"
        commands={[
          ...paletteCommands(),
          ...extensions.commands.map((c) => ({
            id: `ext:${c.extensionId}:${c.id}`,
            label: c.title,
            category: t('nav.extensions'),
          })),
        ]}
        onRunCommand={(id) => {
          useUi.getState().set({ paletteOpen: false });
          const [kind, extensionId, command] = id.split(':');
          if (kind === 'ext' && extensionId !== undefined && command !== undefined) {
            runExtensionCommand(extensionId, command);
          } else COMMANDS.find((c) => c.id === id)?.run({ zone: viewer.zone });
        }}
        searchItems={async (q, signal) => {
          if (q.trim() === '') return [];
          const r = await api.search.query({ text: q, limit: 20, zone: viewer.zone });
          if (signal.aborted || !r.ok) return [];
          return r.value.map((h) => ({
            id: h.item.id,
            label: h.item.title,
            ...(h.directoryPath === null ? {} : { description: h.directoryPath }),
          }));
        }}
        onPick={(mode, id) => {
          useUi.getState().set({ paletteOpen: false });
          if (mode === 'goto') useUi.getState().select(id);
        }}
      />
      <ToastRegion queue={toasts} />
    </>
  );
}
