import type { Directory } from '@synqroy/core';
import { revealView } from './layoutActions.js';
import { useUi } from './store.js';

/**
 * Opens the folder list on an event: its folders are opened, the event is selected and the list
 * is brought to the front. The way back from the calendar to where something is kept.
 */
export function showInDirectory(
  itemId: string,
  directoryId: string | null,
  directories: readonly Directory[],
): void {
  const parentOf = new Map(directories.map((d) => [String(d.id), d.parentId] as const));
  const open = new Set(useUi.getState().expanded);
  let at: string | null = directoryId;
  for (let guard = 0; at !== null && guard < 200; guard++) {
    open.add(at);
    const up = parentOf.get(at);
    at = up ?? null;
  }
  useUi.getState().set({
    expanded: open,
    explorerSelection: new Set([itemId]),
    folder: directoryId,
  });
  revealView('explorer.directories');
}
