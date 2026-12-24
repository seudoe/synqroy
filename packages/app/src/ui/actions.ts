/**
 * User actions as plain async functions over the generated API. Commands, menus, drag handlers
 * and shortcuts all call these (prompt 04 §9: every action is a command).
 */
import type { Directory } from '@synqroy/core';
import { createToastQueue, TOAST_TIMEOUT_MS, type ToastContentData } from '@synqroy/ui-kit';
import { api, ApiError, unwrap } from './api.js';
import { useUi } from './store.js';
import { t } from './i18n.js';
import { queryClient } from './queries.js';

export const toasts = createToastQueue(3);

export const notify = (content: ToastContentData, timeout: number = TOAST_TIMEOUT_MS): void => {
  toasts.add(content, { timeout });
};

export const reportError = (e: unknown, title = 'That did not work'): void => {
  const message = e instanceof ApiError ? e.message : 'Something went wrong. Nothing was changed.';
  notify({ title, description: message, tone: 'danger' });
};

/** Runs an action; failures become a toast and resolve `undefined`. */
export async function attempt<T>(fn: () => Promise<T>, title?: string): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    reportError(e, title);
    return undefined;
  }
}

export async function undo(): Promise<void> {
  const r = await api.ops.undo({});
  if (r.ok)
    notify({
      title: 'Undone',
      tone: 'success',
      action: { label: 'Redo', onAction: () => void redo() },
    });
  else if (r.error.code === 'NOT_FOUND') notify({ title: 'Nothing to undo' });
  else if (r.error.code === 'UNDO_CONFLICT') {
    notify({
      title: 'Some changes were edited since',
      description: 'Undoing would overwrite them.',
      tone: 'warning',
      action: {
        label: 'Undo anyway',
        onAction: () => {
          void api.ops.undo({ force: true });
        },
      },
    });
  } else reportError(new ApiError(r.error), 'Could not undo');
}

export async function redo(): Promise<void> {
  const r = await api.ops.redo({});
  if (r.ok) notify({ title: 'Redone', tone: 'success' });
  else if (r.error.code === 'NOT_FOUND') notify({ title: 'Nothing to redo' });
  else reportError(new ApiError(r.error), 'Could not redo');
}

const withUndo = (title: string): ToastContentData => ({
  title,
  action: { label: 'Undo', onAction: () => void undo() },
});

export async function deleteItems(ids: readonly string[]): Promise<void> {
  const r = await attempt(() => unwrap(api.items.delete({ ids: [...ids] })), 'Could not delete');
  if (r !== undefined)
    notify(
      withUndo(r.deleted === 1 ? 'Moved to trash' : `${String(r.deleted)} items moved to trash`),
    );
}

export async function restoreItems(ids: readonly string[]): Promise<void> {
  await attempt(() => unwrap(api.items.restore({ ids: [...ids] })), 'Could not restore');
}

export async function setItemsVisible(ids: readonly string[], visible: boolean): Promise<void> {
  // The call takes a limited number at a time.
  for (let at = 0; at < ids.length; at += 5000) {
    const some = ids.slice(at, at + 5000);
    await attempt(() => unwrap(api.items.setHidden({ ids: some, hidden: !visible })));
  }
}

export async function moveItems(ids: readonly string[], directoryId: string | null): Promise<void> {
  const r = await attempt(
    () => unwrap(api.items.move({ ids: [...ids], directoryId })),
    'Could not move',
  );
  if (r !== undefined && r.moved > 0)
    notify(withUndo(r.moved === 1 ? 'Moved' : `${String(r.moved)} items moved`));
}

export async function createDirectory(
  parentId: string | null,
  name: string,
): Promise<string | undefined> {
  const d = await attempt(
    () => unwrap(api.directories.create({ parentId, name })),
    'Could not create the directory',
  );
  return d?.id;
}

export async function renameItem(id: string, title: string): Promise<void> {
  try {
    await unwrap(api.items.update({ id, changes: { title } }));
  } catch (e) {
    if (e instanceof ApiError && e.code === 'ITEM_LOCKED') useUi.getState().set({ lockedItem: id });
    else reportError(e, 'Could not rename');
  }
}

export async function renameDirectory(id: string, name: string): Promise<void> {
  await attempt(() => unwrap(api.directories.rename({ id, name })), 'Could not rename');
}

export async function moveDirectory(id: string, parentId: string | null): Promise<void> {
  const d = await attempt(
    () => unwrap(api.directories.move({ id, parentId })),
    'Could not move the directory',
  );
  if (d !== undefined) notify(withUndo('Directory moved'));
}

export async function deleteDirectory(id: string): Promise<void> {
  const r = await attempt(
    () => unwrap(api.directories.delete({ id })),
    'Could not delete the directory',
  );
  if (r !== undefined) {
    notify(
      withUndo(`Moved to trash (${String(r.directories)} directories, ${String(r.items)} items)`),
    );
  }
}

/**
 * Moves several folders to the Trash. A folder whose parent is chosen too goes with that parent,
 * so it is left out here (asking for it again would fail, as it is already gone).
 */
export async function deleteDirectories(
  ids: readonly string[],
  parentOf: (id: string) => string | null | undefined,
): Promise<void> {
  const chosen = new Set(ids);
  const hasChosenParent = (id: string): boolean => {
    for (let p = parentOf(id); p !== null && p !== undefined; p = parentOf(p)) {
      if (chosen.has(p)) return true;
    }
    return false;
  };
  const top = ids.filter((id) => !hasChosenParent(id));
  if (top.length === 1 && top[0] !== undefined) return deleteDirectory(top[0]);
  let done = 0;
  for (const id of top) {
    const r = await attempt(
      () => unwrap(api.directories.delete({ id })),
      'Could not delete the directory',
    );
    if (r !== undefined) done++;
  }
  if (done > 0) notify({ title: `${String(done)} folders moved to trash` });
}

export async function restoreDirectory(id: string): Promise<void> {
  await attempt(() => unwrap(api.directories.restore({ id })), 'Could not restore the directory');
}

export async function patchDirectory(
  id: string,
  patch: {
    hidden?: boolean;
    color?: string | null;
    shades?: Directory['shades'] | null;
    icon?: string | null;
  },
): Promise<void> {
  await attempt(
    () => unwrap(api.directories.patch({ id, ...patch })),
    'Could not update the directory',
  );
}

export const refreshAll = (): Promise<void> => queryClient.invalidateQueries();

/** Writes everything (or the given directories) to a file the user picks. */
export async function exportData(
  format: 'json' | 'ics',
  directoryIds: string[] | null = null,
): Promise<void> {
  await attempt(async () => {
    const out = await unwrap(api.exchange.export({ format, directoryIds }));
    const saved = await unwrap(
      api.shell.saveTextFile({ defaultName: out.filename, content: out.content }),
    );
    if (saved.saved) notify({ title: t('data.exported', { count: out.count }), tone: 'success' });
  }, t('data.exportFailed'));
}

/** Asks for a Synqroy export file and imports it (a snapshot is taken first). */
export async function importData(): Promise<void> {
  await attempt(async () => {
    const file = await unwrap(api.shell.openTextFile({ extensions: ['json'] }));
    if (file.content === null) return;
    const r = await unwrap(api.exchange.import({ content: file.content }));
    await refreshAll();
    notify({
      title: t('data.imported', { items: r.items, directories: r.directories }),
      ...(r.skipped > 0 ? { description: t('data.importedSkipped', { skipped: r.skipped }) } : {}),
      tone: r.skipped > 0 ? 'warning' : 'success',
    });
  }, t('data.importFailed'));
}
