/**
 * The assistant's changes (prompt 09 §4, §6). A request is planned into ordinary operations with
 * the actor `ai`, checked against the AI's own grants inside the write transaction, and applied as
 * one undoable group. A preview is the same thing rolled back, so what is shown is what happens.
 */
import type { WriteRequest } from '@synqroy/ai';
import {
  folderColors,
  pickAutoColor,
  AlertSchema,
  OpBuilder,
  Temporal,
  addDays,
  appendSortKey,
  domainError,
  err,
  keyBetween,
  newAlertId,
  newDirectoryId,
  newItemId,
  newOpGroupId,
  newOpId,
  ok,
  parseRRule,
  resolve,
  resolveInDirectory,
  resolveMove,
  treeOf,
  validateItem,
  type AclContext,
  type Alert,
  type Directory,
  type DirectoryId,
  type DomainError,
  type ErrorCode,
  type IanaZone,
  type Item,
  type ItemId,
  type ItemTemporal,
  type Operation,
  type OpsState,
  type PlainDate,
  type Principal,
  type RecurrenceException,
  type Result,
  type TrackerLink,
} from '@synqroy/core';
import type { Db } from '@synqroy/host/db';
import { applyOperations } from '@synqroy/host/pipeline';
import { exceptionsFor, getItem, listDirectories } from '@synqroy/host/queries';
import { aiContext, type WriteDeps } from './assistantAccess.js';
import { parseWhen, whenText, type When } from './assistantTime.js';

export const AI: Principal = { type: 'ai' };

export type { WriteDeps };

export interface FieldChange {
  readonly field: string;
  readonly before: string;
  readonly after: string;
}
export interface PreviewRow {
  readonly kind: 'create' | 'update' | 'move' | 'delete' | 'status' | 'alerts' | 'link' | 'folder';
  readonly title: string;
  /** Set for items that exist (or will, once applied). */
  readonly itemId?: string;
  readonly detail: string;
  readonly changes: readonly FieldChange[];
  /** Titles of busy items this would overlap. */
  readonly conflicts: readonly string[];
}

export interface Preview {
  readonly rows: readonly PreviewRow[];
  readonly items: number;
  readonly deletions: number;
  readonly createsDirectory: boolean;
  /** What each existing item looked like; applying fails if one has changed since. */
  readonly revisions: Readonly<Record<string, number>>;
}

class Refused extends Error {
  constructor(readonly error: DomainError) {
    super(error.message);
  }
}
const refuse = (code: ErrorCode, message: string): never => {
  throw new Refused(domainError(code, message));
};

interface Plan {
  readonly ops: Operation[];
  readonly preview: Preview;
}

/** Builds the operations for a list of requests. Later requests see earlier ones. */
class Planner {
  private readonly b: OpBuilder;
  private readonly ops: Operation[] = [];
  private readonly rows: PreviewRow[] = [];
  private readonly items = new Map<string, Item>();
  private readonly dirs: Directory[];
  private readonly acl: AclContext;
  private readonly revisions: Record<string, number> = {};
  private readonly touched = new Set<string>();
  private deletions = 0;
  private createsDirectory = false;

  constructor(
    private readonly deps: WriteDeps,
    private readonly zone: IanaZone,
  ) {
    this.b = new OpBuilder({
      actor: AI,
      deviceId: deps.deviceId,
      groupId: newOpGroupId(deps.ids),
      now: deps.now(),
      newOpId: () => newOpId(deps.ids),
    });
    this.dirs = listDirectories(deps.db);
    this.acl = aiContext(deps.db, deps.now());
  }

  private push(op: Operation | undefined): void {
    if (op !== undefined) this.ops.push(op);
  }

  /** An item as it will be at this point of the plan. Hidden items do not exist. */
  private item(id: string): Item {
    const known = this.items.get(id);
    if (known !== undefined) return known;
    const found = getItem(this.deps.db, id);
    if (
      found === undefined ||
      found.deletedAt !== undefined ||
      !resolve(this.acl, AI, found, 'read_basic').allowed
    ) {
      return refuse('NOT_FOUND', `No item with the id ${id}.`);
    }
    this.revisions[found.id] = found.revision;
    return found;
  }

  private keep(item: Item): void {
    this.items.set(item.id, item);
    this.touched.add(item.id);
  }

  private pathOf(id: DirectoryId | null): string {
    const names: string[] = [];
    let cur = id;
    while (cur !== null) {
      const dir = this.dirs.find((d) => d.id === cur);
      if (dir === undefined) break;
      names.unshift(dir.name);
      cur = dir.parentId;
    }
    return names.join('/') || 'No folder';
  }

  /** The folder at `path`, creating missing parts when asked to. */
  private directory(path: string, create: boolean): DirectoryId | null {
    let parent: DirectoryId | null = null;
    for (const raw of path.split('/')) {
      const name = raw.trim();
      if (name === '') continue;
      const found: Directory | undefined = this.dirs.find(
        (d) => d.parentId === parent && d.name.toLowerCase() === name.toLowerCase(),
      );
      if (found !== undefined) {
        parent = found.id;
        continue;
      }
      if (!create) {
        return refuse('NOT_FOUND', `There is no folder "${path}". Check list_directories.`);
      }
      const now = this.deps.now();
      const dir: Directory = {
        id: newDirectoryId(this.deps.ids),
        parentId: parent,
        name,
        kind: 'normal',
        sortKey: appendSortKey(treeOf(this.dirs), parent),
        color: pickAutoColor(folderColors(this.dirs)),
        hidden: false,
        ownerScope: { type: 'user', id: this.deps.userId },
        revision: 0,
        createdAt: now,
        updatedAt: now,
      };
      this.dirs.push(dir);
      this.createsDirectory = true;
      this.push(this.b.createDirectory(dir));
      this.rows.push({
        kind: 'folder',
        title: this.pathOf(dir.id),
        detail: 'New folder',
        changes: [],
        conflicts: [],
      });
      parent = dir.id;
    }
    return parent;
  }

  private when(text: string): When {
    const w = parseWhen(text, this.zone);
    return w ?? refuse('VALIDATION_FAILED', `"${text}" is not a date or a time.`);
  }

  /** The time of an item from what the model gave, filling in from the current one. */
  private temporal(
    type: Item['semanticType'],
    input: { start?: string | undefined; end?: string | undefined; due?: string | undefined },
    current?: ItemTemporal,
  ): ItemTemporal {
    const zone = this.zone;
    const at = input.start ?? input.due;
    const period = (from: PlainDate, last: PlainDate): ItemTemporal => {
      if (last < from) refuse('VALIDATION_FAILED', 'The end is before the start.');
      return {
        shape: 'calendar_period',
        startDate: from,
        endDate: addDays(last, 1),
        granularity: 'day',
      };
    };
    const interval = (from: When, to: When): ItemTemporal => {
      if (from.kind !== 'time' || to.kind !== 'time') {
        return refuse('VALIDATION_FAILED', 'Give both ends as dates, or both as times.');
      }
      if (to.instant <= from.instant)
        refuse('VALIDATION_FAILED', 'The end must be after the start.');
      return {
        shape: 'interval',
        start: from.instant,
        startZone: zone,
        end: to.instant,
        endZone: zone,
      };
    };
    if (at === undefined) {
      if (input.end === undefined) {
        return current ?? refuse('VALIDATION_FAILED', 'Give a start or a due date.');
      }
      if (current?.shape === 'interval') {
        return interval({ kind: 'time', instant: current.start }, this.when(input.end));
      }
      if (current?.shape === 'calendar_period') {
        const end = this.when(input.end);
        if (end.kind === 'date') return period(current.startDate, end.date);
      }
      return refuse('VALIDATION_FAILED', 'Give the start as well as the end.');
    }
    const from = this.when(at);
    if (from.kind === 'date') {
      const to = input.end === undefined ? undefined : this.when(input.end);
      if (to?.kind === 'time') {
        return refuse('VALIDATION_FAILED', 'Give both ends as dates, or both as times.');
      }
      return period(from.date, to?.date ?? from.date);
    }
    if (input.end !== undefined) return interval(from, this.when(input.end));
    // A new start alone keeps how long it was.
    const length =
      current?.shape === 'interval'
        ? Date.parse(current.end) - Date.parse(current.start)
        : type === 'event' || type === 'log'
          ? 3_600_000
          : 0;
    if (length === 0 || (input.due !== undefined && input.start === undefined)) {
      return { shape: 'moment', at: from.instant, zone };
    }
    const end = Temporal.Instant.from(from.instant).add({ milliseconds: length });
    return interval(from, {
      kind: 'time',
      instant: end.toString({ smallestUnit: 'second' }) as never,
    });
  }

  private conflicts(temporal: ItemTemporal, availability: Item['availability'], self: string) {
    if (temporal.shape !== 'interval' || availability === 'free') return [];
    return this.deps.db
      .all(
        `SELECT json FROM items WHERE deleted_at IS NULL AND recurring = 0 AND shape = 'interval'
           AND start_ms < ? AND end_ms > ? AND id != ? LIMIT 20`,
        [Date.parse(temporal.end), Date.parse(temporal.start), self],
      )
      .map((r) => JSON.parse(String(r.json)) as Item)
      .filter(
        (i) =>
          i.hidden !== true &&
          (i.availability === 'busy' || i.availability === 'unavailable') &&
          resolve(this.acl, AI, i, 'read_basic').allowed,
      )
      .map((i) => i.title)
      .slice(0, 3);
  }

  private newAlerts(item: Item, minutesBefore: readonly number[]): void {
    for (const minutes of new Set(minutesBefore)) {
      const alert: Alert = AlertSchema.parse({
        id: newAlertId(this.deps.ids),
        itemId: item.id,
        trigger: { type: 'relative', anchor: 'start', offset: `-PT${String(minutes)}M` },
        source: 'user',
        channels: ['desktop'],
        persistent: false,
        enabled: true,
      });
      this.push(this.b.upsertAlert(null, alert));
    }
  }

  private override(series: Item, recurrenceId: string, kind: 'cancelled' | object): void {
    if (series.recurrence === undefined) refuse('VALIDATION_FAILED', 'That item does not repeat.');
    const before =
      (exceptionsFor(this.deps.db, [series.id]).get(series.id) ?? []).find(
        (e) => e.recurrenceId === recurrenceId,
      ) ?? null;
    this.push(
      this.b.upsertException(before, {
        seriesId: series.id,
        recurrenceId,
        ...(kind === 'cancelled'
          ? { kind }
          : { kind: 'override', override: { ...before?.override, ...kind } }),
        revision: before === null ? 0 : before.revision + 1,
      } as unknown as RecurrenceException),
    );
    this.touched.add(series.id);
  }

  /** The rules the item editor applies: status for the type, a readable repeat rule, and so on. */
  private check(item: Item): void {
    const r = validateItem(item);
    if (!r.ok) refuse('VALIDATION_FAILED', r.error.message);
  }

  private patch(before: Item, after: Item): void {
    this.check(after);
    const op = this.b.patchItem(before, after);
    if (op === undefined) return;
    this.push(op);
    this.keep({ ...after, revision: before.revision + 1 });
  }

  add(request: WriteRequest): void {
    switch (request.tool) {
      case 'create_item':
        this.create(request.args);
        return;
      case 'update_item':
        this.update(request.args);
        return;
      case 'move_item': {
        const { id, directory, createMissing } = request.args;
        const before = this.item(id);
        const to = this.directory(directory, createMissing === true);
        if (to === before.directoryId) return;
        this.push(this.b.moveItem(before, to));
        this.keep({ ...before, directoryId: to, revision: before.revision + 1 });
        this.row('move', before, 'Move', [
          { field: 'Folder', before: this.pathOf(before.directoryId), after: this.pathOf(to) },
        ]);
        return;
      }
      case 'delete_item': {
        const { id, occurrence } = request.args;
        const before = this.item(id);
        if (occurrence === undefined) this.push(this.b.deleteItem(before));
        else this.override(before, occurrence, 'cancelled');
        this.touched.add(before.id);
        this.deletions++;
        this.row(
          'delete',
          before,
          occurrence === undefined ? 'Move to Trash' : `Cancel the one on ${occurrence}`,
        );
        return;
      }
      case 'complete_item': {
        const { id, occurrence, status = 'completed' } = request.args;
        const before = this.item(id);
        if (occurrence === undefined) this.patch(before, { ...before, status });
        else this.override(before, occurrence, { status });
        this.row('status', before, occurrence === undefined ? 'Status' : `On ${occurrence}`, [
          { field: 'Status', before: before.status, after: status },
        ]);
        return;
      }
      case 'set_alerts': {
        const { id, minutesBefore } = request.args;
        const item = this.item(id);
        const mine = this.deps.db
          .all('SELECT json FROM alerts WHERE item_id = ?', [item.id])
          .map((r) => JSON.parse(String(r.json)) as Alert)
          .filter((a) => a.source === 'user');
        for (const a of mine) this.push(this.b.removeAlert(a));
        this.newAlerts(item, minutesBefore);
        this.touched.add(item.id);
        this.row('alerts', item, 'Reminders', [
          {
            field: 'Reminders',
            before: `${String(mine.length)} set`,
            after: minutesBefore.map((m) => `${String(m)} min before`).join(', ') || 'none',
          },
        ]);
        return;
      }
      case 'link_to_tracker': {
        const tracker = this.item(request.args.trackerId);
        if (tracker.semanticType !== 'tracker') {
          refuse('VALIDATION_FAILED', 'That item is not a tracker.');
        }
        const links = this.deps.db
          .all('SELECT json FROM tracker_links WHERE tracker_id = ?', [tracker.id])
          .map((r) => JSON.parse(String(r.json)) as TrackerLink);
        let last =
          links
            .map((l) => l.sortKey)
            .sort()
            .at(-1) ?? null;
        for (const id of request.args.itemIds) {
          const item = this.item(id);
          if (links.some((l) => l.itemId === item.id) || item.id === tracker.id) continue;
          last = keyBetween(last, null);
          this.push(
            this.b.setTrackerLink(null, {
              trackerId: tracker.id,
              itemId: item.id,
              sortKey: last,
            }),
          );
          this.touched.add(item.id);
          this.row('link', item, `Link to ${tracker.title}`);
        }
        return;
      }
      case 'create_directory':
        this.directory(request.args.path, true);
        return;
    }
  }

  private row(
    kind: PreviewRow['kind'],
    item: Item,
    detail: string,
    changes: readonly FieldChange[] = [],
    conflicts: readonly string[] = [],
  ): void {
    this.rows.push({ kind, title: item.title, itemId: item.id, detail, changes, conflicts });
  }

  private create(args: Extract<WriteRequest, { tool: 'create_item' }>['args']): void {
    const now = this.deps.now();
    const temporal = this.temporal(args.type, args);
    const directoryId = args.directory === undefined ? null : this.directory(args.directory, true);
    const item: Item = {
      id: newItemId(this.deps.ids),
      ownerScope: { type: 'user', id: this.deps.userId },
      directoryId,
      title: args.title,
      semanticType: args.type,
      temporal,
      availability: args.availability ?? (args.type === 'event' ? 'busy' : 'free'),
      priority: (args.priority ?? 2) as Item['priority'],
      status: 'planned',
      tags: args.tags ?? [],
      createdBy: { type: 'ai' },
      source: { kind: 'ai' },
      managedBy: null,
      syncMode: 'none',
      metadata: {},
      revision: 0,
      createdAt: now,
      updatedAt: now,
      ...(args.description === undefined ? {} : { description: args.description }),
      ...(args.location === undefined ? {} : { location: args.location }),
      ...(args.repeat === undefined
        ? {}
        : { recurrence: { kind: 'rule', rrule: args.repeat.replace(/^RRULE:/i, '') } }),
    };
    this.check(item);
    if (item.recurrence?.kind === 'rule' && !parseRRule(item.recurrence.rrule).ok) {
      refuse('VALIDATION_FAILED', `"${item.recurrence.rrule}" is not a repeat rule.`);
    }
    this.push(this.b.createItem(item));
    this.keep(item);
    if (args.alertsMinutesBefore !== undefined) this.newAlerts(item, args.alertsMinutesBefore);
    const detail = [
      args.type,
      whenText(temporal, this.zone),
      item.recurrence === undefined ? '' : 'repeats',
      args.directory ?? '',
    ];
    this.row(
      'create',
      item,
      detail.filter(Boolean).join(' · '),
      [],
      this.conflicts(temporal, item.availability, item.id),
    );
  }

  private update(args: Extract<WriteRequest, { tool: 'update_item' }>['args']): void {
    const before = this.item(args.id);
    const { start, end, due, type, priority, ...rest } = args.changes;
    const patch: Record<string, unknown> = Object.fromEntries(
      Object.entries(rest).filter(([, v]) => v !== undefined),
    );
    if (priority !== undefined) patch.priority = priority;
    if (type !== undefined) patch.semanticType = type;
    if (start !== undefined || end !== undefined || due !== undefined) {
      // One occurrence of a series starts from that occurrence, not from the first one.
      const base = args.occurrence === undefined ? before.temporal : undefined;
      patch.temporal = this.temporal(type ?? before.semanticType, { start, end, due }, base);
    }
    const text = (field: string, value: unknown): string => {
      if (field === 'temporal') return whenText(value as ItemTemporal, this.zone);
      if (Array.isArray(value)) return value.join(', ');
      if (typeof value === 'string') return value;
      return typeof value === 'number' ? String(value) : '';
    };
    const label = (field: string): string =>
      field === 'temporal' ? 'Time' : field === 'semanticType' ? 'Type' : field;
    const changes = Object.entries(patch).map(([field, value]) => ({
      field: label(field),
      before: text(field, before[field as keyof Item]),
      after: text(field, value),
    }));
    const after = { ...before, ...patch };
    if (args.occurrence === undefined) this.patch(before, after);
    else {
      if (type !== undefined) {
        refuse('VALIDATION_FAILED', 'The type applies to the whole series, not one occurrence.');
      }
      this.override(before, args.occurrence, patch);
    }
    this.row(
      'update',
      before,
      args.occurrence === undefined
        ? before.recurrence === undefined
          ? 'Change'
          : 'Change every occurrence'
        : `Change the one on ${args.occurrence}`,
      changes,
      patch.temporal === undefined
        ? []
        : this.conflicts(after.temporal, after.availability, before.id),
    );
  }

  result(): Plan {
    return {
      ops: this.ops,
      preview: {
        rows: this.rows,
        items: this.touched.size,
        deletions: this.deletions,
        createsDirectory: this.createsDirectory,
        revisions: this.revisions,
      },
    };
  }
}

const notAllowed = (detail: string): DomainError =>
  domainError('ACL_DENIED', `The assistant is not allowed to do that: ${detail}`);

/** Inside the write transaction, so access taken away a moment ago is already gone. */
function authorizeAi(
  ctx: AclContext,
  before: OpsState,
  ops: readonly Operation[],
): DomainError | undefined {
  const created = new Map<string, Item>();
  const itemOf = (id: string): Item | undefined => created.get(id) ?? before.items.get(id);
  const check = (r: { allowed: boolean; reason: { detail: string } }): DomainError | undefined =>
    r.allowed ? undefined : notAllowed(r.reason.detail);
  for (const op of ops) {
    let denied: DomainError | undefined;
    const on = (
      id: string,
      level: 'update' | 'delete' | 'manage_alerts',
    ): DomainError | undefined => {
      const item = itemOf(id);
      return item === undefined
        ? domainError('NOT_FOUND', 'The item does not exist.')
        : check(resolve(ctx, AI, item, level));
    };
    // Anything not listed is refused by the default.
    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- see above
    switch (op.kind) {
      case 'item.create':
        created.set(op.payload.item.id, op.payload.item);
        denied = check(resolveInDirectory(ctx, AI, op.payload.item.directoryId, 'create'));
        break;
      case 'item.patch':
        denied = on(op.entity.id, 'update');
        break;
      case 'item.delete':
        denied = on(op.entity.id, 'delete');
        break;
      case 'item.move': {
        const item = itemOf(op.entity.id);
        denied =
          item === undefined
            ? domainError('NOT_FOUND', 'The item does not exist.')
            : check(resolveMove(ctx, AI, item, op.payload.to));
        break;
      }
      case 'exception.upsert': {
        const e = op.payload.after;
        denied = on(e.seriesId, e.kind === 'cancelled' ? 'delete' : 'update');
        break;
      }
      case 'alert.upsert':
        denied = on(op.payload.after.itemId, 'manage_alerts');
        break;
      case 'alert.remove':
        denied = on(op.payload.entity.itemId, 'manage_alerts');
        break;
      case 'trackerLink.set':
        denied = on(op.payload.after.trackerId, 'update') ?? on(op.payload.after.itemId, 'update');
        break;
      case 'directory.create':
        denied = check(
          resolveInDirectory(ctx, AI, op.payload.directory.parentId, 'manage_directories'),
        );
        break;
      default:
        denied = notAllowed('that kind of change is not offered');
    }
    if (denied !== undefined) return denied;
  }
  return undefined;
}

function planFor(deps: WriteDeps, zone: IanaZone, requests: readonly WriteRequest[]): Result<Plan> {
  try {
    const planner = new Planner(deps, zone);
    for (const r of requests) planner.add(r);
    const plan = planner.result();
    return plan.ops.length === 0
      ? err(domainError('OP_INVALID', 'There is nothing to change.'))
      : ok(plan);
  } catch (e) {
    if (e instanceof Refused) return err(e.error);
    throw e;
  }
}

class DryRun extends Error {}

function ownersOf(op: Operation): ItemId[] {
  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- others load their own
  switch (op.kind) {
    case 'exception.upsert':
      return [op.payload.after.seriesId];
    case 'alert.upsert':
      return [op.payload.after.itemId];
    case 'alert.remove':
      return [op.payload.entity.itemId];
    case 'trackerLink.set':
      return [op.payload.after.trackerId, op.payload.after.itemId];
    default:
      return [];
  }
}

function apply(deps: WriteDeps, ops: readonly Operation[], dryRun: boolean) {
  return applyOperations(deps, AI, ops, {
    origin: 'ai',
    authorize: (db: Db, before, o) => {
      const parents = o.flatMap((op) =>
        op.kind === 'directory.create' ? [op.payload.directory] : [],
      );
      // Alert, exception and link operations do not load their item; the check needs it.
      const items = new Map(before.items);
      for (const id of o.flatMap(ownersOf)) {
        const found = items.has(id) ? undefined : getItem(db, id);
        if (found !== undefined) items.set(found.id, found);
      }
      return authorizeAi(aiContext(db, deps.now(), parents), { ...before, items }, o);
    },
    inTx: (db) => {
      if (dryRun) throw new DryRun();
      db.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('redo_stack', '[]')");
    },
  });
}

/** What the requests would do, checked by the same rules that apply them. */
export function previewWrites(
  deps: WriteDeps,
  zone: IanaZone,
  requests: readonly WriteRequest[],
): Result<Preview> {
  const plan = planFor(deps, zone, requests);
  if (!plan.ok) return plan;
  try {
    const r = apply(deps, plan.value.ops, true);
    return r.ok ? ok(plan.value.preview) : err(r.error);
  } catch (e) {
    if (e instanceof DryRun) return ok(plan.value.preview);
    throw e;
  }
}

export interface AppliedWrites {
  readonly groupId: string;
  readonly preview: Preview;
}

export function applyWrites(
  deps: WriteDeps,
  zone: IanaZone,
  requests: readonly WriteRequest[],
  expected?: Readonly<Record<string, number>>,
): Result<AppliedWrites> {
  const plan = planFor(deps, zone, requests);
  if (!plan.ok) return plan;
  const { ops, preview } = plan.value;
  for (const [id, revision] of Object.entries(expected ?? {})) {
    if (preview.revisions[id] !== revision) {
      return err(
        domainError('REVISION_CONFLICT', 'Something changed since this was suggested. Ask again.'),
      );
    }
  }
  const r = apply(deps, ops, false);
  return r.ok ? ok({ groupId: ops[0]?.groupId ?? '', preview }) : err(r.error);
}
