/**
 * The main view as tabs (decision N132): the command box and the tabs in the title bar, and one
 * body per loaded tab. The calendar is always first and is not a tab that can be closed.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Button,
  EditorTabs,
  IconButton,
  InlineMessage,
  KeyboardShortcut,
  TitleBar,
  type EditorTab,
} from '@synqroy/ui-kit';
import { HOME, keepLoaded } from '../layout/tabs.js';
import { api, unwrap } from './api.js';
import { CalendarView } from './CalendarView.js';
import { ExtensionPage } from './ExtensionPage.js';
import { useExtensionUi } from './extensionUi.js';
import { InstallPage } from './ExtensionsView.js';
import { ExtensionViewHost, viewKey, type ViewInfo } from './ExtensionViews.js';
import { t } from './i18n.js';
import { useExtensionLogos } from './extensionLogos.js';
import { useInstall } from './installFlow.js';
import {
  closeOtherPages,
  closePage,
  openPage,
  togglePagePin,
  togglePanel,
} from './layoutActions.js';
import { SettingsView } from './SettingsView.js';
import { useUi, type MainPage } from './store.js';
import { TrashView } from './TrashView.js';
import type { Viewer } from './viewer.js';
import { useMeta } from './viewBox.js';
import { extViewId } from './views.js';

/** How often idle tabs are looked for. */
const SWEEP_MS = 30_000;

const findView = (views: readonly ViewInfo[], page: MainPage): ViewInfo | undefined =>
  views.find((v) => viewKey(v) === page);

function useInstalled() {
  return useQuery({ queryKey: ['extensions'], queryFn: () => unwrap(api.extensions.list({})) });
}

/** The title and icon of each page. */
function useTabInfo(): (
  page: MainPage,
) => Pick<EditorTab, 'title' | 'icon' | 'iconUrl' | 'logoUrl'> {
  const views = useExtensionUi().views;
  const installed = useInstalled().data;
  const meta = useMeta();
  const logos = useExtensionLogos(views.map((v) => v.extensionId));
  return (page) => {
    if (page === 'settings') return { title: t('nav.settings'), icon: 'settings' };
    if (page === 'trash') return { title: t('explorer.trash'), icon: 'trash' };
    if (page === 'install') return { title: t('ext.title'), icon: 'puzzle' };
    if (page.startsWith('extension:')) {
      const id = page.slice('extension:'.length);
      return { title: installed?.find((e) => e.id === id)?.name ?? id, icon: 'puzzle' };
    }
    const view = findView(views, page);
    if (view === undefined) return { title: page.split(':')[2] ?? page, icon: 'puzzle' };
    const { icon, iconUrl } = meta(extViewId(view));
    // A view with no icon of its own shows its extension's logo; the extension's page keeps the puzzle.
    const logo = iconUrl === undefined ? logos.get(view.extensionId)?.logo : undefined;
    return {
      title: view.title,
      icon,
      iconUrl,
      ...(logo === null || logo === undefined ? {} : { logoUrl: logo }),
    };
  };
}

/**
 * Keeps track of which tabs are loaded, closes the tabs of an extension that is uninstalled, and
 * drops a package whose consent tab was closed without an answer.
 */
export function useTabUpkeep(): void {
  useEffect(() => {
    const refresh = (left?: MainPage): void => {
      const s = useUi.getState();
      s.set({ loaded: keepLoaded(s.loaded, s.tabs, s.page, Date.now(), left) });
    };
    refresh();
    const off = useUi.subscribe((s, prev) => {
      if (s.page === prev.page && s.tabs === prev.tabs) return;
      refresh(prev.page);
      const had = prev.tabs.some((x) => x.page === 'install');
      const pending = useInstall.getState().pending;
      if (had && pending !== undefined && !s.tabs.some((x) => x.page === 'install')) {
        useInstall.setState({ pending: undefined });
        void api.extensions.cancelPending({ token: pending.token });
      }
    });
    const sweep = window.setInterval(() => {
      refresh();
    }, SWEEP_MS);
    return () => {
      off();
      window.clearInterval(sweep);
    };
  }, []);

  const installed = useInstalled().data;
  const before = useRef<readonly string[]>([]);
  useEffect(() => {
    if (installed === undefined) return;
    const now = installed.map((e) => e.id);
    const gone = before.current.filter((id) => !now.includes(id));
    before.current = now;
    for (const id of gone) {
      for (const { page } of useUi.getState().tabs) {
        if (page === `extension:${id}` || page.startsWith(`view:${id}:`)) closePage(page);
      }
    }
  }, [installed]);
}

/** Fixed, so the tabs after it never move when they shrink. */
const COMMAND_BOX = { display: 'grid', flex: 'none', inlineSize: '16rem' } as const;

/** The end of the title bar: the way back to the website (web only), and the panel button. */
function TitleActions(): ReactNode {
  const position = useUi((s) => s.panelPosition);
  const web = api.platform === 'web';
  // The web app lives at /user/<name>/calendar; the dashboard is one level up.
  const dashboard = web
    ? /^(\/user\/[^/]+)\/calendar/.exec(window.location.pathname)?.[1]
    : undefined;
  return (
    <>
      {dashboard !== undefined && (
        <Button
          variant="ghost"
          icon="chevron-left"
          onPress={() => {
            window.location.assign(dashboard);
          }}
        >
          {t('titlebar.dashboard')}
        </Button>
      )}
      {web && (
        <Button
          variant="secondary"
          onPress={() => {
            window.open('/download', '_blank', 'noopener');
          }}
        >
          {t('titlebar.download')}
        </Button>
      )}
      <IconButton
        icon={position === 'bottom' ? 'panel-bottom' : 'panel-right'}
        label={t('cmd.togglePanel')}
        onPress={togglePanel}
      />
    </>
  );
}

/** The title bar: the command box, then the tabs. */
export function AppTitleBar({ devProfile }: { readonly devProfile: string | null }): ReactNode {
  const page = useUi((s) => s.page);
  const tabs = useUi((s) => s.tabs);
  const loaded = useUi((s) => s.loaded);
  const info = useTabInfo();
  const mac = api.platform === 'darwin';
  return (
    <TitleBar
      leading={
        <>
          <strong>{t('app.name')}</strong>
          {devProfile !== null && (
            <strong role="status" style={DEV_BANNER}>
              {t('app.devHost', { profile: devProfile })}
            </strong>
          )}
          <div style={COMMAND_BOX}>
            <Button
              variant="secondary"
              icon="search"
              onPress={() => {
                useUi.getState().set({ paletteOpen: true, paletteMode: 'commands' });
              }}
            >
              {t('titlebar.command')}
              <KeyboardShortcut keys="Mod+K" platform={mac ? 'mac' : 'other'} />
            </Button>
          </div>
        </>
      }
      tabs={
        <EditorTabs
          home={{ id: HOME, title: t('nav.calendar'), icon: 'calendar' }}
          tabs={tabs.map((x) => ({
            id: x.page,
            pinned: x.pinned,
            asleep: x.page !== page && loaded[x.page] === undefined,
            ...info(x.page),
          }))}
          activeId={page}
          onSelect={(id) => {
            openPage(id as MainPage);
          }}
          onClose={(id) => {
            closePage(id as MainPage);
          }}
          onTogglePin={(id) => {
            togglePagePin(id as MainPage);
          }}
          onCloseOthers={(id) => {
            openPage(id as MainPage);
            closeOtherPages(id as MainPage);
          }}
        />
      }
      trailing={<TitleActions />}
      insetStart={mac ? 78 : 0}
      insetEnd={mac || api.platform === 'web' ? 0 : 140}
    />
  );
}

/** Impossible to mistake for the real calendar. */
const DEV_BANNER = {
  background: '#a2490b',
  color: '#ffffff',
  borderRadius: 4,
  padding: '2px 10px',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  minInlineSize: 0,
} as const;

function PageBody({ page }: { readonly page: MainPage }): ReactNode {
  const views = useExtensionUi().views;
  if (page === 'settings') return <SettingsView />;
  if (page === 'trash') return <TrashView />;
  if (page === 'install') return <InstallPage />;
  if (page.startsWith('extension:')) return <ExtensionPage id={page.slice('extension:'.length)} />;
  const view = findView(views, page);
  return view === undefined ? (
    <InlineMessage tone="info">{t('tabs.unavailable')}</InlineMessage>
  ) : (
    <ExtensionViewHost view={view} />
  );
}

const SHOWN = { blockSize: '100%', minBlockSize: 0, overflow: 'auto' } as const;
const HIDDEN = { display: 'none' } as const;

/** The calendar, or a tab. Loaded tabs stay in the document, hidden, so they keep their state. */
export function MainView({ viewer }: { readonly viewer: Viewer }): ReactNode {
  const page = useUi((s) => s.page);
  const loaded = useUi((s) => s.loaded);
  return (
    <>
      {page === HOME && <CalendarView viewer={viewer} />}
      {Object.keys(loaded).map((key) => (
        <div key={key} style={key === page ? SHOWN : HIDDEN}>
          <PageBody page={key as MainPage} />
        </div>
      ))}
    </>
  );
}

/** The name of what the main view shows. */
export function useMainTitle(): string {
  const page = useUi((s) => s.page);
  const info = useTabInfo();
  return page === HOME ? t('nav.calendar') : info(page).title;
}
