import { useMemo, useState, type ReactNode, useEffect } from 'react';
import type { Directory, PlainDate, Status } from '@synqroy/core';
import {
  Checkbox,
  CounterStrip,
  IconButton,
  MiniCalendar,
  Tree,
  visibleRange,
  type CounterKind,
  type MenuEntry,
  type TreeNode,
  visibilityStates,
} from '@synqroy/ui-kit';
import type { ItemRow } from '../ipc/index.js';
import {
  createDirectory,
  deleteDirectories,
  deleteDirectory,
  deleteItems,
  moveDirectory,
  refreshAll,
  moveItems,
  patchDirectory,
  renameDirectory,
  renameItem,
  setItemsVisible,
} from './actions.js';
import { madeBy, useExtensionLogos, type ExtensionLogos } from './extensionLogos.js';
import { t } from './i18n.js';
import { folderLook, itemLook } from './folderLook.js';
import { FolderColorDialog } from './FolderColorDialog.js';
import {
  useCounters,
  useDirectories,
  useItemRows,
  useSavedViews,
  useVirtualFolders,
} from './queries.js';
import { byDate, dayOfRow, isPast } from './rowOrder.js';
import { useUi } from './store.js';
import { requestNewItem } from './newItem.js';
import { goCalendar, openPage, revealView } from './layoutActions.js';
import { ViewBox } from './viewBox.js';
import type { Viewer } from './viewer.js';
import { runExtensionCommand, useExtensionUi } from './extensionUi.js';

/** The time, renewed each minute, so that items grey out as they end. */
function useMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 60_000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  return now;
}

const compactDate = (row: ItemRow, zone: string, locale: string): string | undefined => {
  if (row.startMs !== null) {
    return new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'short',
      timeZone: zone,
    }).format(row.startMs);
  }
  if (row.startDate !== null) {
    return new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    }).format(Date.parse(`${row.startDate}T00:00:00Z`));
  }
  return undefined;
};

export function buildTree(
  dirs: readonly Directory[],
  rows: readonly ItemRow[],
  viewer: Pick<Viewer, 'zone' | 'locale'>,
  nowMs: number,
  logos: ExtensionLogos = new Map(),
): TreeNode[] {
  const itemsBy = new Map<string | null, ItemRow[]>();
  for (const r of rows) {
    const list = itemsBy.get(r.directoryId) ?? [];
    list.push(r);
    itemsBy.set(r.directoryId, list);
  }
  const childrenBy = new Map<string | null, Directory[]>();
  for (const d of dirs) {
    const list = childrenBy.get(d.parentId) ?? [];
    list.push(d);
    childrenBy.set(d.parentId, list);
  }
  const order = byDate(viewer.zone);
  const byId = new Map(dirs.map((d) => [String(d.id), d] as const));
  const itemNodes = (parent: string | null): TreeNode[] =>
    [...(itemsBy.get(parent) ?? [])].sort(order).map((r): TreeNode => {
      const date = compactDate(r, viewer.zone, viewer.locale);
      const look = itemLook(folderLook(byId, r.directoryId), r.status as Status);
      return {
        ...look,
        ...madeBy(logos, r.extensionId),
        visible: !r.hidden,
        kind: 'item',
        id: r.id,
        name: r.title,
        type: r.semanticType as never,
        ...(date === undefined ? {} : { date }),
        ...(isPast(r, nowMs, viewer.zone) ? { past: true } : {}),
        priority: r.priority as never,
        completed: r.status === 'completed',
        cancelled: r.status === 'cancelled',
      };
    });
  const build = (parent: string | null, depth: number): TreeNode[] => {
    const dirNodes: TreeNode[] = (childrenBy.get(parent) ?? [])
      .slice()
      .sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.name.localeCompare(b.name))
      .map((d) => ({
        kind: 'directory' as const,
        id: d.id,
        name: d.name,
        color: folderLook(byId, d.id).color,
        count: (itemsBy.get(d.id) ?? []).length,
        children: depth > 32 ? [] : build(d.id, depth + 1),
      }));
    return [...dirNodes, ...itemNodes(parent)];
  };
  return build(null, 0);
}

/** Whether a directory beside it has the name already, however it is capitalised. */
const nameTaken = (
  dirs: readonly Directory[] | undefined,
  parentId: string | null,
  name: string,
  self?: string,
): boolean =>
  dirs?.some(
    (d) => d.parentId === parentId && d.id !== self && d.name.toLowerCase() === name.toLowerCase(),
  ) === true;

const COUNTER_FILTERS: Record<CounterKind, string> = {
  now: 'is:ongoing',
  active: 'is:pending',
  upcoming: 'is:upcoming',
  overdue: 'is:overdue',
  today: 'on:today',
};

/** What the search view shows when a counter or a virtual folder is picked. */
function showSearch(text: string): void {
  useUi.getState().set({ searchText: text });
  revealView('search');
}

function Loading({ title }: { readonly title: string }): ReactNode {
  return <ViewBox title={title}>{null}</ViewBox>;
}

export function OverviewView({ viewer }: { readonly viewer: Viewer }): ReactNode {
  const dirs = useDirectories().data;
  const checked = useUi((s) => s.checked);
  const checkedIds = useMemo(() => (checked === null ? null : [...checked]), [checked]);
  const allChecked =
    dirs !== undefined && checked !== null && dirs.every((d) => checked.has(String(d.id)));
  const counters = useCounters(allChecked ? null : checkedIds, viewer.zone).data;
  return (
    <ViewBox fit title={t('explorer.overview')}>
      <CounterStrip
        stacked
        counters={{
          now: counters?.happeningNow ?? 0,
          active: counters?.activeCommitments ?? 0,
          upcoming: counters?.upcomingDeadlines ?? 0,
          overdue: counters?.overdue ?? 0,
          today: counters?.today ?? 0,
        }}
        onSelect={(kind) => {
          showSearch(COUNTER_FILTERS[kind]);
        }}
      />
    </ViewBox>
  );
}

export function DirectoriesView({ viewer }: { readonly viewer: Viewer }): ReactNode {
  const dirs = useDirectories().data;
  const rows = useItemRows().data;
  const ui = useUi();
  const checked = ui.checked;
  const nowMs = useMinute();
  const logos = useExtensionLogos((rows ?? []).map((r) => r.extensionId));
  const roots = useMemo(
    () => buildTree(dirs ?? [], rows ?? [], viewer, nowMs, logos),
    [dirs, rows, viewer, nowMs, logos],
  );
  const dirById = useMemo(
    () => new Map((dirs ?? []).map((d) => [String(d.id), d] as const)),
    [dirs],
  );
  const extensionMenus = useExtensionUi().menus;
  const [coloring, setColoring] = useState<string | null>(null);
  const coloringDir = coloring === null ? undefined : dirById.get(coloring);
  const hiddenIds = (rows ?? []).filter((r) => r.hidden).map((r) => r.id);
  // The header box says what the folder boxes under it say.
  const boxes = [...visibilityStates(roots, checked ?? new Set()).values()];
  const allShown = hiddenIds.length === 0 && boxes.every((b) => b === 'checked');
  const someShown = boxes.some((b) => b !== 'unchecked');

  const [naming, setNaming] = useState<{ parentId: string | null } | null>(null);
  /** A name field appears in the tree; the directory is made once it has a name. */
  const startDirectory = (parentId: string | null): void => {
    if (parentId !== null) ui.set({ expanded: new Set([...ui.expanded, parentId]) });
    setNaming({ parentId });
  };

  const menuFor = (ids: readonly string[]): MenuEntry[] => {
    const onlyDir = ids.length === 1 && dirById.has(ids[0] ?? '');
    if (ids.length > 1 && ids.every((id) => dirById.has(id))) {
      // Several folders: the only thing that makes sense for all of them at once.
      return [
        {
          id: 'delete-items',
          label: t('explorer.trashManyDirs', { count: ids.length }),
          icon: 'trash',
        },
      ];
    }
    if (onlyDir) {
      return [
        { id: 'new-item', label: t('explorer.newItemHere'), icon: 'plus' },
        { id: 'new-dir', label: t('explorer.newDirectory'), icon: 'folder' },
        { kind: 'separator', id: 's1' },
        { id: 'rename', label: t('explorer.rename'), icon: 'pencil' },
        { id: 'color', label: t('explorer.color'), icon: 'palette' },
        { id: 'hide', label: t('explorer.hide'), icon: 'eye-off' },
        { kind: 'separator', id: 's2' },
        { id: 'delete-dir', label: t('explorer.trashAction'), icon: 'trash' },
        ...extensionMenus
          .filter(
            (m) =>
              m.location === 'directory/context' ||
              (m.location === 'extension/mount/context' && m.directoryId === ids[0]),
          )
          .map((m) => ({ id: `ext:${m.extensionId}:${m.command}`, label: m.title })),
      ];
    }
    return [
      { id: 'open', label: t('explorer.open'), icon: 'eye' },
      {
        id: 'delete-items',
        label:
          ids.length > 1
            ? t('explorer.trashMany', { count: ids.length })
            : t('explorer.trashAction'),
        icon: 'trash',
      },
      ...(ids.length === 1
        ? [{ id: 'rename', label: t('explorer.rename'), icon: 'pencil' as const }]
        : []),
    ];
  };

  const onMenuAction = (action: string, ids: readonly string[]): void => {
    const id = ids[0];
    if (id === undefined) return;
    const [kind, extensionId, command] = action.split(':');
    if (kind === 'ext' && extensionId !== undefined && command !== undefined) {
      runExtensionCommand(extensionId, command, [id]);
      return;
    }
    switch (action) {
      case 'new-dir':
        startDirectory(id);
        break;
      case 'new-item':
        requestNewItem({ directoryId: id });
        break;
      case 'color':
        setColoring(id);
        break;
      case 'hide':
        void patchDirectory(id, { hidden: true });
        break;
      case 'delete-dir':
        ui.set({ explorerSelection: new Set(), folder: null });
        void deleteDirectory(id);
        break;
      case 'delete-items': {
        // The selection can hold folders and events; each goes to the Trash its own way.
        const dirIds = ids.filter((x) => dirById.has(x));
        const itemIds = ids.filter((x) => !dirById.has(x));
        void (async () => {
          if (itemIds.length > 0) await deleteItems(itemIds);
          if (dirIds.length > 0) {
            ui.set({ explorerSelection: new Set(), folder: null });
            await deleteDirectories(dirIds, (x) => dirById.get(x)?.parentId);
          }
        })();
        break;
      }
      case 'open':
        ui.select(id);
        break;
      default:
        break;
    }
  };

  if (dirs === undefined || checked === null) return <Loading title={t('explorer.directories')} />;

  return (
    <ViewBox
      title={t('explorer.directories')}
      titleExtra={
        <Checkbox
          aria-label={t('explorer.showAll')}
          isSelected={allShown}
          isIndeterminate={!allShown && someShown}
          onChange={() => {
            ui.set({ checked: new Set(allShown ? [] : dirs.map((d) => String(d.id))) });
            if (!allShown) void setItemsVisible(hiddenIds, true);
            goCalendar();
          }}
        >
          {null}
        </Checkbox>
      }
      actions={
        <>
          <IconButton
            label={t('explorer.newDirectory')}
            icon="folder"
            onPress={() => {
              startDirectory(ui.folder);
            }}
          />
          <IconButton
            label={t('explorer.newItem')}
            icon="plus"
            onPress={() => {
              requestNewItem();
            }}
          />
          <IconButton
            label={t('explorer.refresh')}
            icon="refresh"
            onPress={() => {
              void refreshAll();
            }}
          />
          <IconButton
            label={t('explorer.collapseAll')}
            icon="collapse-all"
            isDisabled={ui.expanded.size === 0}
            onPress={() => {
              ui.set({ expanded: new Set() });
            }}
          />
        </>
      }
    >
      {coloringDir !== undefined && (
        <FolderColorDialog
          key={coloringDir.id}
          directory={coloringDir}
          directories={dirById}
          onClose={() => {
            setColoring(null);
          }}
        />
      )}
      <div style={{ blockSize: '100%' }}>
        <Tree
          label={t('explorer.directoriesLabel')}
          roots={roots}
          expanded={ui.expanded}
          onExpandedChange={(next) => {
            ui.set({ expanded: next });
          }}
          selected={ui.explorerSelection}
          onSelectionChange={(next) => {
            const only = next.size === 1 ? [...next][0] : undefined;
            const folder =
              only === undefined
                ? null
                : dirById.has(only)
                  ? only
                  : (rows?.find((r) => r.id === only)?.directoryId ?? null);
            ui.set({ explorerSelection: next, folder });
            goCalendar();
            if (only !== undefined && !dirById.has(only)) ui.select(only);
          }}
          checked={checked}
          onCheckedChange={(next) => {
            ui.set({ checked: next });
            goCalendar();
          }}
          onItemsVisibleChange={(ids, visible) => {
            void setItemsVisible(ids, visible);
            goCalendar();
          }}
          onAction={(id) => {
            if (!dirById.has(id)) {
              ui.select(id);
              const row = rows?.find((r) => r.id === id);
              const day = row === undefined ? undefined : dayOfRow(row, viewer.zone);
              if (day !== undefined) ui.set({ date: day });
            }
            goCalendar();
          }}
          onRename={(id, name) => {
            if (name === '') return t('explorer.nameNeeded');
            if (!dirById.has(id)) void renameItem(id, name);
            else {
              if (nameTaken(dirs, dirById.get(id)?.parentId ?? null, name, id))
                return t('explorer.nameTaken', { name });
              void renameDirectory(id, name);
            }
            return null;
          }}
          creating={
            naming === null
              ? undefined
              : {
                  parentId: naming.parentId,
                  onCommit: (name) => {
                    if (nameTaken(dirs, naming.parentId, name))
                      return t('explorer.nameTaken', { name });
                    setNaming(null);
                    void createDirectory(naming.parentId, name);
                    return null;
                  },
                  onCancel: () => {
                    setNaming(null);
                  },
                }
          }
          canDrop={(ids, target) => dirById.has(target) && !ids.includes(target)}
          onMove={(ids, target) => {
            const dirsMoved = ids.filter((i) => dirById.has(i));
            const itemsMoved = ids.filter((i) => !dirById.has(i));
            for (const d of dirsMoved) void moveDirectory(d, target);
            if (itemsMoved.length > 0) void moveItems(itemsMoved, target);
          }}
          contextMenu={menuFor}
          onMenuAction={onMenuAction}
        />
      </div>
    </ViewBox>
  );
}

export function FoldersView(): ReactNode {
  const folders = useVirtualFolders().data;
  return (
    <ViewBox fit title={t('explorer.virtualFolders')}>
      <ul style={{ margin: 0, padding: '0 12px', listStyle: 'none', fontSize: 13 }}>
        <li>
          <button
            type="button"
            style={{ all: 'unset', cursor: 'pointer', padding: '4px 0' }}
            onClick={() => {
              openPage('trash');
            }}
          >
            {t('explorer.trash')}
          </button>
        </li>
        {(folders ?? []).map((f) => (
          <li key={f.id}>
            <button
              type="button"
              style={{ all: 'unset', cursor: 'pointer', padding: '4px 0' }}
              onClick={() => {
                showSearch(f.query);
              }}
            >
              {f.name}
            </button>
          </li>
        ))}
      </ul>
    </ViewBox>
  );
}

export function SavedViewsView(): ReactNode {
  const dirs = useDirectories().data;
  const views = useSavedViews().data;
  return (
    <ViewBox fit title={t('explorer.savedViews')}>
      <ul style={{ margin: 0, padding: '0 12px', listStyle: 'none', fontSize: 13 }}>
        {(views ?? []).length === 0 && <li style={{ opacity: 0.7 }}>{t('explorer.noViews')}</li>}
        {(views ?? []).map((v) => (
          <li key={v.id}>
            <button
              type="button"
              style={{ all: 'unset', cursor: 'pointer', padding: '4px 0' }}
              onClick={() => {
                goCalendar();
                useUi.getState().set({
                  view: v.view,
                  nDays: v.nDays,
                  checked:
                    v.directoryIds === null
                      ? new Set((dirs ?? []).map((d) => String(d.id)))
                      : new Set(v.directoryIds),
                });
              }}
            >
              {v.name}
            </button>
          </li>
        ))}
      </ul>
    </ViewBox>
  );
}

export function MiniCalendarView({ viewer }: { readonly viewer: Viewer }): ReactNode {
  const ui = useUi();
  const range = visibleRange(ui.view, ui.date ?? viewer.today, viewer.weekStart, ui.nDays);
  return (
    <ViewBox fit title={t('nav.calendar')}>
      <MiniCalendar
        label={t('explorer.miniCalendar')}
        value={ui.date ?? viewer.today}
        onChange={(d: PlainDate) => {
          ui.set({ date: d });
          goCalendar();
        }}
        highlight={range}
      />
    </ViewBox>
  );
}
