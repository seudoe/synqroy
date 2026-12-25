/**
 * The in-transaction authoriser for non-owner actors (prompt 05 §5.4, G7). It rebuilds the ACL
 * context from the database inside the write transaction, so a revoked or disabled extension is
 * refused even when its request was validated a moment earlier. Inaccessible ids are reported as
 * `NOT_FOUND`, the same as missing ones, so an extension cannot probe for hidden items.
 */
import {
  GrantSchema,
  domainError,
  principalKey,
  resolve,
  resolveInDirectory,
  resolveMove,
  treeOf,
  type AclContext,
  type Capability,
  type DomainError,
  type Grant,
  type Instant,
  type Item,
  type Operation,
  type OpsState,
  type Principal,
  type PrincipalState,
} from '@synqroy/core';
import type { Db } from './db.js';
import { parseDirectory } from './store.js';

export type InstallStatus = 'active' | 'disabled' | 'quarantined' | 'revoked';

export interface InstallationRow {
  readonly id: string;
  readonly version: string;
  readonly status: InstallStatus;
  readonly dev: boolean;
  readonly approved: readonly Capability[];
  readonly manageOwnItems: boolean;
  readonly approvedOrigins: readonly string[];
  readonly mountDirectoryId: string | null;
}

export function loadAclContext(db: Db, now: Instant, safeMode = false): AclContext {
  const dirs = db.all('SELECT json FROM directories').map((r) => parseDirectory(r.json));
  const grants: Grant[] = [];
  for (const r of db.all('SELECT json FROM grants')) {
    const g = GrantSchema.safeParse(JSON.parse(String(r.json)));
    if (g.success) grants.push(g.data);
  }
  const principals = new Map<string, PrincipalState>();
  for (const r of db.all('SELECT id, status, approved, manage_own_items FROM installations')) {
    const p: Principal = { type: 'installation', id: String(r.id) as never };
    principals.set(principalKey(p), {
      status: r.status as InstallStatus,
      capabilities: new Set(JSON.parse(String(r.approved)) as Capability[]),
      manageOwnItems: Number(r.manage_own_items) === 1,
    });
  }
  const acl = Number(db.get('SELECT value FROM meta WHERE key = ?', ['acl_version'])?.value ?? 0);
  return { aclVersion: acl, tree: treeOf(dirs), grants, principals, safeMode, now };
}

const notFound = (what: string): DomainError => domainError('NOT_FOUND', `${what} does not exist.`);
const denied = (message: string): DomainError => domainError('ACL_DENIED', message);

/** Metadata keys an extension may touch: its own namespace only. */
function foreignMetadata(before: Item | undefined, after: Item, ns: string): boolean {
  const keys = new Set([...Object.keys(before?.metadata ?? {}), ...Object.keys(after.metadata)]);
  for (const k of keys) {
    if (k === ns) continue;
    if (JSON.stringify(before?.metadata[k]) !== JSON.stringify(after.metadata[k])) return true;
  }
  return false;
}

export function authorizeOps(
  ctx: AclContext,
  actor: Principal,
  before: OpsState,
  ops: readonly Operation[],
  /** Items in the Trash that this actor put there itself; only those may be restored. */
  ownTrash: ReadonlySet<string> = new Set(),
): DomainError | undefined {
  if (actor.type !== 'installation') return denied('This actor cannot change data.');
  const ns = actor.id;
  const state = ctx.principals.get(principalKey(actor));
  if (state?.status !== 'active') {
    return domainError('EXTENSION_DISABLED' as never, 'This extension is not active.');
  }
  const restored = new Set<string>();
  for (const op of ops) {
    if (op.actor.type !== 'installation' || op.actor.id !== ns) {
      return denied('The operation names a different actor.');
    }
    switch (op.kind) {
      case 'item.create': {
        const it = op.payload.item;
        const d = resolveInDirectory(ctx, actor, it.directoryId, 'create');
        if (!d.allowed) return denied(d.reason.detail);
        if (it.createdBy.type !== 'installation' || it.createdBy.id !== ns) {
          return denied('createdBy must name the calling extension.');
        }
        if (it.source.kind === 'extension' && it.source.extensionId !== ns) {
          return denied('source must name the calling extension.');
        }
        if (it.managedBy !== null && it.managedBy !== ns) return denied('managedBy must be you.');
        if (it.managedBy !== null && !state.manageOwnItems) {
          return denied('The user has not allowed this extension to manage its own items.');
        }
        if (foreignMetadata(undefined, it, ns)) return denied('Only your own metadata namespace.');
        break;
      }
      case 'item.patch':
      case 'item.delete':
      case 'item.restore':
      case 'item.move': {
        const stored = before.items.get(op.entity.id);
        if (stored === undefined) return notFound('The item');
        if (op.kind === 'item.restore' && ownTrash.has(op.entity.id)) restored.add(op.entity.id);
        // Once restored in this call, it is judged like any live item.
        const it = restored.has(op.entity.id) ? { ...stored, deletedAt: undefined } : stored;
        const level =
          op.kind === 'item.patch' ? 'update' : op.kind === 'item.move' ? 'move' : 'delete';
        const readable = resolve(ctx, actor, it, 'discover').allowed;
        if (!readable) return notFound('The item');
        const r =
          op.kind === 'item.move'
            ? resolveMove(ctx, actor, it, op.payload.to)
            : resolve(ctx, actor, it, level);
        if (!r.allowed) return denied(r.reason.detail);
        if (op.kind === 'item.patch') {
          const keys = Object.keys(op.payload.after);
          if (keys.includes('managedBy') || keys.includes('source')) {
            return denied('managedBy and source cannot be changed.');
          }
          const meta = op.payload.after.metadata;
          if (meta !== undefined && foreignMetadata(it, { ...it, metadata: meta }, ns)) {
            return denied('Only your own metadata namespace.');
          }
        }
        break;
      }
      case 'exception.upsert':
      case 'exception.remove':
      case 'alert.upsert':
      case 'alert.remove': {
        const itemId = op.kind.startsWith('exception')
          ? ((op.payload as { after?: { seriesId: string }; entity?: { seriesId: string } }).after
              ?.seriesId ?? (op.payload as { entity?: { seriesId: string } }).entity?.seriesId)
          : ((op.payload as { after?: { itemId: string }; entity?: { itemId: string } }).after
              ?.itemId ?? (op.payload as { entity?: { itemId: string } }).entity?.itemId);
        const it = itemId === undefined ? undefined : before.items.get(itemId);
        if (it === undefined || !resolve(ctx, actor, it, 'discover').allowed) {
          return notFound('The item');
        }
        if (op.kind.startsWith('alert')) {
          // Only its own alerts: the user's and other extensions' are never touched.
          const p = op.payload as {
            before?: { installationId?: string } | null;
            after?: { installationId?: string };
            entity?: { installationId?: string };
          };
          const touched = [p.before, p.after, p.entity].filter(
            (a) => a !== undefined && a !== null,
          );
          const own = (actor as { id: string }).id;
          if (touched.some((a) => a.installationId !== own)) {
            return denied('Only the extension that added an alert may change it.');
          }
        }
        const lvl = op.kind.startsWith('alert') ? 'manage_alerts' : 'update';
        const r = resolve(ctx, actor, it, lvl);
        if (!r.allowed) return denied(r.reason.detail);
        break;
      }
      case 'directory.create': {
        const r = resolveInDirectory(
          ctx,
          actor,
          op.payload.directory.parentId,
          'manage_directories',
        );
        if (!r.allowed) return denied(r.reason.detail);
        break;
      }
      case 'directory.rename':
      case 'directory.move':
      case 'directory.patch':
      case 'directory.delete':
      case 'directory.restore': {
        const id = op.entity.id as never;
        if (!ctx.tree.has(id)) return notFound('The directory');
        const r = resolveInDirectory(ctx, actor, id, 'manage_directories');
        if (!r.allowed) return denied(r.reason.detail);
        if (op.kind === 'directory.move') {
          const to = resolveInDirectory(ctx, actor, op.payload.to, 'manage_directories');
          if (!to.allowed) return denied(to.reason.detail);
        }
        break;
      }
      case 'grant.set':
      case 'grant.remove':
      case 'trackerLink.set':
      case 'trackerLink.remove':
      case 'overlay.upsert':
      case 'overlay.remove':
      case 'extData.set':
      case 'extData.remove':
        // Permissions, links, overlays and saved extension data belong to the owner (an extension
        // saves its data through `storage`, never as an operation).
        return denied('Extensions cannot change permissions, links or overlays.');
    }
  }
  return undefined;
}
