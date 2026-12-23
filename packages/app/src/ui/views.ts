/** Every tab the app knows: the built-in ones and the ones extensions add (prompt 15 §4). */
import type { IconName } from '@synqroy/ui-kit';
import type { ViewDef } from '../layout/model.js';
import type { ExtensionUiDto } from '../ipc/index.js';
import { t } from './i18n.js';
import { devHostProfile } from './launch.js';
import { iconKey } from './viewIcons.js';

export interface ViewMeta {
  readonly id: string;
  readonly title: string;
  /** What the activity bar and the panel title bar say when this is the top tab. */
  readonly label: string;
  readonly icon: IconName;
  /** An extension’s own icon, as an SVG address. */
  readonly iconUrl?: string | undefined;
  readonly badge?: number | undefined;
}

interface Builtin extends ViewDef {
  readonly title: string;
  readonly label?: string;
  readonly icon: IconName;
}

const builtins = (): readonly Builtin[] => [
  {
    id: 'explorer.overview',
    place: 'sidebar',
    container: 'explorer',
    title: t('explorer.overview'),
    label: t('nav.calendar'),
    icon: 'calendar-days',
  },
  {
    id: 'explorer.directories',
    place: 'sidebar',
    container: 'explorer',
    title: t('explorer.directories'),
    icon: 'folder',
  },
  {
    id: 'explorer.folders',
    place: 'sidebar',
    container: 'explorer',
    title: t('explorer.virtualFolders'),
    icon: 'filter',
  },
  {
    id: 'explorer.savedViews',
    place: 'sidebar',
    container: 'explorer',
    title: t('explorer.savedViews'),
    icon: 'list',
  },
  {
    id: 'explorer.calendar',
    place: 'sidebar',
    container: 'explorer',
    title: t('nav.calendar'),
    icon: 'calendar',
  },
  { id: 'search', place: 'sidebar', container: 'search', title: t('nav.search'), icon: 'search' },
  {
    id: 'extensions',
    place: 'sidebar',
    container: 'extensions',
    title: t('nav.extensions'),
    icon: 'puzzle',
  },
  { id: 'details', place: 'panel', container: 'details', title: t('ai.tabDetails'), icon: 'info' },
  {
    id: 'assistant',
    place: 'panel',
    container: 'assistant',
    title: t('ai.tabAssistant'),
    icon: 'sparkles',
  },
  {
    id: 'gcal',
    place: 'sidebar',
    container: 'gcal',
    title: t('gcal.title'),
    icon: 'google-calendar',
  },
  {
    id: 'gmail',
    place: 'sidebar',
    container: 'gmail',
    title: t('gmail.title'),
    icon: 'gmail',
  },
  ...(devHostProfile === null
    ? []
    : [
        {
          id: 'devtools',
          place: 'sidebar',
          container: 'devtools',
          title: t('nav.devtools'),
          icon: 'keyboard',
        } satisfies Builtin,
      ]),
];

type ExtensionView = ExtensionUiDto['views'][number];

/** The layout id of an extension view; `ext:` never clashes with a built-in id. */
export const extViewId = (v: { extensionId: string; id: string }): string =>
  `ext:${v.extensionId}:${v.id}`;

/** Main-view extension pages are not tabs: they have no place in the layout. */
export const inLayout = (v: ExtensionView): boolean => v.location !== 'main';

export function viewDefs(extViews: readonly ExtensionView[]): readonly ViewDef[] {
  return [
    ...builtins().map(({ id, place, container }) => ({ id, place, container })),
    ...extViews.filter(inLayout).map((v): ViewDef => ({
      id: extViewId(v),
      place: v.location === 'panel' ? 'panel' : 'sidebar',
      container: `ext:${v.extensionId}`,
    })),
  ];
}

export function viewMeta(
  id: string,
  extViews: readonly ExtensionView[],
  icons: Readonly<Record<string, string>> = {},
): ViewMeta {
  const own = builtins().find((b) => b.id === id);
  if (own !== undefined) {
    return { id, title: own.title, label: own.label ?? own.title, icon: own.icon };
  }
  const ext = extViews.find((v) => extViewId(v) === id);
  if (ext === undefined) return { id, title: id, label: id, icon: 'puzzle' };
  return {
    id,
    title: ext.title,
    label: ext.title,
    icon: 'puzzle',
    ...(icons[iconKey(ext)] === undefined ? {} : { iconUrl: icons[iconKey(ext)] }),
    ...(ext.badge === null ? {} : { badge: ext.badge }),
  };
}
