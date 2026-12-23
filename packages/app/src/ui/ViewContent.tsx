/** What each tab shows. A tab is found by its id; unknown ones show nothing. */
import type { ReactNode } from 'react';
import { AssistantPane } from './AssistantPane.js';
import { Details } from './Details.js';
import DevPanel from './DevPanel.js';
import {
  DirectoriesView,
  FoldersView,
  MiniCalendarView,
  OverviewView,
  SavedViewsView,
} from './Explorer.js';
import { ExtensionsSidebar } from './ExtensionsSidebar.js';
import { ExtensionViewHost } from './ExtensionViews.js';
import { useExtensionUi } from './extensionUi.js';
import { t } from './i18n.js';
import { SearchView } from './SearchView.js';
import { extViewId } from './views.js';
import { GcalPane } from './GcalPane.js';
import { GmailPane } from './GmailPane.js';
import { ViewBox } from './viewBox.js';
import type { Viewer } from './viewer.js';

export function ViewContent({
  id,
  viewer,
}: {
  readonly id: string;
  readonly viewer: Viewer;
}): ReactNode {
  const views = useExtensionUi().views;
  switch (id) {
    case 'explorer.overview':
      return <OverviewView viewer={viewer} />;
    case 'explorer.directories':
      return <DirectoriesView viewer={viewer} />;
    case 'explorer.folders':
      return <FoldersView />;
    case 'explorer.savedViews':
      return <SavedViewsView />;
    case 'explorer.calendar':
      return <MiniCalendarView viewer={viewer} />;
    case 'search':
      return (
        <ViewBox title={t('nav.search')}>
          <SearchView viewer={viewer} />
        </ViewBox>
      );
    case 'extensions':
      return <ExtensionsSidebar />;
    case 'details':
      return <Details viewer={viewer} />;
    case 'gmail':
      return (
        <ViewBox title={t('gmail.title')}>
          <GmailPane />
        </ViewBox>
      );
    case 'gcal':
      return (
        <ViewBox title={t('gcal.title')}>
          <GcalPane />
        </ViewBox>
      );
    case 'assistant':
      return (
        <ViewBox title={t('ai.tabAssistant')}>
          <AssistantPane />
        </ViewBox>
      );
    case 'devtools':
      return (
        <ViewBox title={t('nav.devtools')}>
          <DevPanel />
        </ViewBox>
      );
    default: {
      const view = views.find((v) => extViewId(v) === id);
      return view === undefined ? null : (
        <ViewBox title={view.title}>
          <ExtensionViewHost view={view} />
        </ViewBox>
      );
    }
  }
}
