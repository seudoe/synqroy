/** Checks what a capture found against the calendar, and adds what the user accepts (prompt 10). */
import {
  TemporalSchema,
  findDuplicate,
  matchFolder,
  normalizeCandidate,
  parseCaptureAnswer,
  startOfDay,
  addDays,
  dateInZone,
  type CaptureDraft,
  type IanaZone,
  type Instant,
  type Item,
} from '@synqroy/core';
import { listDirectories, queryWindow } from '@synqroy/host/queries';
import type { FolderOption, ReviewEntry } from '../capture.js';
import type { IpcResult } from '../ipc/define.js';
import { whenText } from './assistantTime.js';
import type { DataService } from './service.js';

export function folderOptions(svc: DataService): FolderOption[] {
  const all = listDirectories(svc.db);
  const byId = new Map(all.map((d) => [d.id, d]));
  return all
    .map((d) => {
      const names: string[] = [];
      for (let cur: typeof d | undefined = d; cur !== undefined;) {
        names.unshift(cur.name);
        cur = cur.parentId === null ? undefined : byId.get(cur.parentId);
      }
      return { id: d.id, path: names.join('/') };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Items on the day `draft` happens, to compare titles with. */
export function sameDay(
  svc: DataService,
  draft: CaptureDraft,
  zone: IanaZone,
  now: Instant,
): Item[] {
  const t = draft.temporal;
  const day =
    t.shape === 'calendar_period'
      ? t.startDate
      : dateInZone(t.shape === 'moment' ? t.at : t.start, zone);
  return queryWindow(
    svc.db,
    {
      start: startOfDay(day, zone),
      end: startOfDay(addDays(day, 1), zone),
      viewerZone: zone,
      directoryIds: null,
    },
    now,
  ).entries.map((e) => e.item);
}

export interface ReviewInput {
  readonly data: unknown;
  readonly zone: IanaZone;
  readonly locale: string;
  readonly now: Instant;
  readonly defaultDirectoryId: string | null;
}

export type Review =
  | { readonly kind: 'unreadable' }
  | {
      readonly kind: 'read';
      readonly entries: readonly ReviewEntry[];
      readonly reason?: string;
      readonly folders: readonly FolderOption[];
    };

export function review(svc: DataService, input: ReviewInput): Review {
  const answer = parseCaptureAnswer(input.data);
  if (answer === undefined) return { kind: 'unreadable' };
  const folders = folderOptions(svc);
  const fallback = folders.some((f) => f.id === input.defaultDirectoryId)
    ? input.defaultDirectoryId
    : null;
  const entries = answer.candidates.map((c): ReviewEntry => {
    const base = {
      title: c.title,
      type: c.semanticType,
      directoryId: fallback,
      ...(c.sourceText === undefined ? {} : { sourceText: c.sourceText }),
    };
    const made = normalizeCandidate(c, input);
    if (!made.ok) return { ...base, when: '', notes: c.ambiguities, invalid: made.reason };
    const hint = c.destinationHint;
    const folder = hint === undefined ? undefined : matchFolder(hint, folders);
    const twin = findDuplicate(
      made.draft,
      sameDay(svc, made.draft, input.zone, input.now),
      input.zone,
    );
    return {
      ...base,
      when:
        whenText(made.draft.temporal, input.zone) +
        // Said in the words that were read, so a wrong reading is easy to spot.
        (made.draft.recurrence === undefined ? '' : ` · repeats: ${c.recurrenceText ?? ''}`),
      notes: made.notes,
      draft: made.draft,
      directoryId: folder?.id ?? fallback,
      ...(hint !== undefined && folder === undefined ? { createPath: hint } : {}),
      ...(twin === undefined
        ? {}
        : { duplicate: `${twin.title} (${whenText(twin.temporal, input.zone)})` }),
    };
  });
  return {
    kind: 'read',
    entries,
    folders,
    ...(answer.noEventsReason === undefined ? {} : { reason: answer.noEventsReason }),
  };
}

export interface Accepted {
  readonly draft: CaptureDraft;
  readonly directoryId: string | null;
  readonly createPath?: string;
}

/** Adds the accepted entries as one step that can be undone together. */
export function addCaptured(
  svc: DataService,
  entries: readonly Accepted[],
): IpcResult<{ groupId: string }> {
  const placed: { draft: CaptureDraft; directoryId: string | null }[] = [];
  for (const entry of entries) {
    if (!TemporalSchema.safeParse(entry.draft.temporal).success) {
      return { ok: false, error: { code: 'VALIDATION_FAILED', message: 'The time is not valid.' } };
    }
    let directoryId = entry.directoryId;
    if (entry.createPath !== undefined) {
      directoryId = null;
      for (const raw of entry.createPath.split('/')) {
        const name = raw.trim();
        if (name === '') continue;
        const found = listDirectories(svc.db).find(
          (d) => d.parentId === directoryId && d.name.toLowerCase() === name.toLowerCase(),
        );
        if (found !== undefined) {
          directoryId = found.id;
          continue;
        }
        const made = svc.directoriesCreate({ parentId: directoryId, name });
        if (!made.ok) return made;
        directoryId = made.value.id;
      }
    }
    placed.push({ draft: entry.draft, directoryId });
  }
  return svc.captureCreate(placed);
}

interface Args extends ReviewInput {
  readonly entries: readonly Accepted[];
  readonly groupId: string;
}

/** The main process's door (`xhost.capture`, never reachable from a renderer). */
export function captureOp(svc: DataService, op: string, raw: unknown): IpcResult<unknown> {
  const a = raw as Args;
  switch (op) {
    case 'review':
      return { ok: true, value: review(svc, a) };
    case 'folders':
      return { ok: true, value: folderOptions(svc) };
    case 'add':
      return addCaptured(svc, a.entries);
    case 'undo':
      return svc.opsUndoGroup(a.groupId);
    default:
      return { ok: false, error: { code: 'IPC_FORBIDDEN', message: 'Unknown operation.' } };
  }
}
