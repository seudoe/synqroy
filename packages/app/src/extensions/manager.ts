/**
 * ExtensionManager (prompt 05 §4, §9): install, update, rollback, enable/disable, approvals and
 * uninstall. It never touches data directly: persistent state lives in the data service behind
 * `admin`. A synchronous registry mirrors the installations so the router's checks stay cheap;
 * every mutation updates the registry first (so a revoke is effective at once) and then persists.
 */
import { aboutOf } from '@synqroy/protocol';
import { incompatibility } from './compat.js';
import { randomBytes } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { domainError, err, ok, type Capability, type Result } from '@synqroy/core';
import { compareSemVer, parseSemVer, type Manifest } from '@synqroy/protocol';
import type { ExtensionInfoDto, PendingInstallDto } from '@synqroy/app/ipc/contract';
import {
  checkApproval,
  escalation,
  loadFolder,
  loadZip,
  pruneVersions,
  versionDir,
  writePackage,
  type Approval,
  type Package,
} from './installer.js';
import type { ExtState } from '@synqroy/host/router';
import type { HostSupervisor } from './supervisor.js';

/** The version folder of an installed package, for whoever serves or runs its files. */
export interface ServedPackage {
  readonly id: string;
  /** The version directory that holds `manifest.json`. */
  readonly dir: string;
}
export type PackageResolver = (id: string) => ServedPackage | undefined;

export type Admin = (
  op: string,
  args: unknown,
) => Promise<Result<unknown, { message: string; code?: string }>>;

interface Row {
  readonly id: string;
  readonly version: string;
  readonly status: 'active' | 'disabled' | 'quarantined' | 'revoked';
  readonly dev: boolean;
  readonly approved: readonly Capability[];
  readonly manageOwnItems: boolean;
  readonly approvedOrigins: readonly string[];
  readonly mountDirectoryId: string | null;
  readonly manifest: Manifest;
  readonly sha256: string;
  readonly crashes: readonly number[];
}

export interface ManagerDeps {
  readonly root: string;
  readonly appVersion: string;
  readonly admin: Admin;
  readonly supervisor: HostSupervisor;
  readonly forgetRouter: (id: string) => void;
  readonly clock: () => number;
  readonly onChanged: () => void;
  readonly memoryMb?: (id: string) => number | null;
  readonly inFlight?: (id: string) => number;
}

interface Pending {
  readonly pkg: Package;
  readonly fromStore: boolean;
  readonly at: number;
  readonly dto: PendingInstallDto;
}

const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 5;

const fail = (code: 'VALIDATION_FAILED' | 'NOT_FOUND', message: string): Result<never> =>
  err(domainError(code, message));

export class ExtensionManager {
  private rows = new Map<string, Row>();
  private readonly previous = new Map<string, string>();
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly deps: ManagerDeps) {}

  // ---- registry ---------------------------------------------------------------------------------

  async refresh(): Promise<void> {
    const r = await this.deps.admin('list', {});
    if (!r.ok) return;
    const next = new Map<string, Row>();
    for (const x of r.value as Record<string, unknown>[]) {
      next.set(String(x.id), {
        id: String(x.id),
        version: String(x.version),
        status: x.status as Row['status'],
        dev: x.dev === true,
        approved: x.approved as Capability[],
        manageOwnItems: x.manageOwnItems === true,
        approvedOrigins: x.approvedOrigins as string[],
        mountDirectoryId: (x.mountDirectoryId as string | null) ?? null,
        manifest: x.manifest as Manifest,
        sha256: String(x.sha256),
        crashes: x.crashes as number[],
      });
    }
    this.rows = next;
    this.previous.clear();
    for (const id of next.keys()) {
      const p = await this.previousVersion(id);
      if (p !== undefined) this.previous.set(id, p);
    }
    this.deps.onChanged();
  }

  /** Synchronous view for the router. */
  state(id: string): ExtState | undefined {
    const r = this.rows.get(id);
    if (r === undefined) return undefined;
    return {
      status: r.status,
      approved: new Set(r.approved),
      dev: r.dev,
      proposals: new Set((r.manifest as { proposals?: string[] }).proposals ?? []),
    };
  }

  /** Adds one capability the user agreed to; network brings the manifest's declared origins. */
  async grantOptional(id: string, capability: Capability): Promise<boolean> {
    const r = this.rows.get(id);
    if (r === undefined) return false;
    const done = await this.setApproval(id, {
      capabilities: [...new Set([...r.approved, capability])],
      origins: capability === 'network' ? r.manifest.network.origins : r.approvedOrigins,
      manageOwnItems: r.manageOwnItems,
    });
    return done.ok;
  }

  mountOf(id: string): string | null {
    return this.rows.get(id)?.mountDirectoryId ?? null;
  }

  caller(id: string): { approvedOrigins: readonly string[]; dev: boolean } | undefined {
    const r = this.rows.get(id);
    return r === undefined ? undefined : { approvedOrigins: r.approvedOrigins, dev: r.dev };
  }

  manifestOf(id: string): Manifest | undefined {
    return this.rows.get(id)?.manifest;
  }
  ids(): string[] {
    return [...this.rows.keys()];
  }
  isRunnable(id: string): boolean {
    return this.rows.get(id)?.status === 'active';
  }
  resolver: PackageResolver = (id) => {
    const r = this.rows.get(id);
    return r === undefined ? undefined : { id, dir: versionDir(this.deps.root, id, r.version) };
  };

  // ---- intake -----------------------------------------------------------------------------------

  /** Validates a package that the main process read (dialog or drop) and parks it for consent. */
  async stage(
    source:
      | {
          kind: 'zip';
          data: Buffer;
          /** The caller checked the store's signature on these bytes. */
          fromStore?: boolean;
        }
      | { kind: 'folder'; path: string },
  ): Promise<Result<PendingInstallDto>> {
    const dev = source.kind === 'folder';
    const opts = { dev, appVersion: this.deps.appVersion };
    const pkgR =
      source.kind === 'zip' ? loadZip(source.data, opts) : await loadFolder(source.path, opts);
    if (!pkgR.ok) return pkgR;
    const pkg = pkgR.value;
    const m = pkg.manifest;
    const prev = this.rows.get(m.id);
    if (prev !== undefined && prev.dev !== dev && !dev) {
      // A store/ZIP package may replace a dev install; the reverse would hide provenance.
    }
    const esc =
      prev === undefined
        ? null
        : escalation(m, { approved: prev.approved, origins: prev.approvedOrigins });
    this.sweep();
    if (this.pending.size >= MAX_PENDING) {
      const oldest = [...this.pending.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest !== undefined) this.pending.delete(oldest[0]);
    }
    const token = randomBytes(18).toString('base64url');
    const dto: PendingInstallDto = {
      token,
      id: m.id,
      name: m.displayName,
      version: m.version,
      description: m.description,
      source: pkg.source,
      dev,
      required: m.capabilities.required,
      optional: m.capabilities.optional,
      origins: m.network.origins,
      disclosures: m.privacy.transmits.map((t) => ({
        origin: t.origin,
        purpose: t.purpose,
        dataCategories: t.dataCategories,
      })),
      installedVersion: prev?.version ?? null,
      escalation:
        esc === null ? null : { capabilities: esc.newCapabilities, origins: esc.newOrigins },
      warnings: pkg.warnings.map((w) => w.message),
    };
    const fromStore = source.kind === 'zip' && source.fromStore === true;
    this.pending.set(token, { pkg, fromStore, at: this.deps.clock(), dto });
    return ok(dto);
  }

  cancel(token: string): void {
    this.pending.delete(token);
  }

  private sweep(): void {
    const now = this.deps.clock();
    for (const [t, p] of this.pending) if (now - p.at > PENDING_TTL_MS) this.pending.delete(t);
  }

  async install(token: string, approval: Approval): Promise<Result<ExtensionInfoDto>> {
    this.sweep();
    const p = this.pending.get(token);
    if (p === undefined)
      return fail('NOT_FOUND', 'That install is no longer waiting. Choose the package again.');
    const m = p.pkg.manifest;
    const ok1 = checkApproval(m, approval);
    if (!ok1.ok) return ok1;
    const prev = this.rows.get(m.id);
    this.pending.delete(token);

    this.deps.supervisor.stop(m.id, 'updating');
    this.deps.forgetRouter(m.id);
    await writePackage(this.deps.root, p.pkg);
    const saved = await this.deps.admin('install', {
      id: m.id,
      version: m.version,
      dev: p.pkg.source === 'folder',
      source: p.fromStore ? 'store' : p.pkg.source,
      sha256: p.pkg.sha256,
      approved: [...approval.capabilities],
      manageOwnItems: approval.manageOwnItems,
      approvedOrigins: [...approval.origins],
      manifest: m,
      mountName: m.contributes.mount?.displayName ?? null,
    });
    if (!saved.ok) {
      await rm(versionDir(this.deps.root, m.id, m.version), { recursive: true, force: true });
      return fail('VALIDATION_FAILED', saved.error.message);
    }
    await this.rememberPackage(m.id, m.version, p.pkg.sha256);
    await pruneVersions(this.deps.root, m.id, [
      m.version,
      ...(prev !== undefined && prev.version !== m.version ? [prev.version] : []),
    ]);
    await this.refresh();
    const info = this.info(m.id);
    return info === undefined ? fail('NOT_FOUND', 'The extension was not saved.') : ok(info);
  }

  // ---- marketplace ------------------------------------------------------------------------------

  /** What is installed from a package file, as the marketplace needs to recognise it. */
  copies(): { id: string; version: string; sha256: string; status: Row['status'] }[] {
    return [...this.rows.values()]
      .filter((r) => !r.dev)
      .map(({ id, version, sha256, status }) => ({ id, version, sha256, status }));
  }

  /** Stops a version the marketplace took back. */
  revoke(id: string): Promise<Result<null>> {
    return this.setStatus(id, 'revoked');
  }

  /**
   * Whether `version` is newer than everything kept here. After a roll back the newer copy is still
   * kept, so the version someone left is not put back on them.
   */
  async isNewer(id: string, version: string): Promise<boolean> {
    const kept = [this.rows.get(id)?.version, await this.previousVersion(id)];
    const next = parseSemVer(version);
    return (
      next !== undefined &&
      kept.every((k) => {
        const have = k === undefined ? undefined : parseSemVer(k);
        return have === undefined || compareSemVer(next, have) > 0;
      })
    );
  }

  /**
   * Installs a newer version without asking, unless it needs more than what was agreed: a new
   * required permission or a website the old version did not name. New optional ones stay off.
   */
  async update(data: Buffer, keepDisabled: boolean): Promise<Result<'updated' | 'needs-consent'>> {
    const staged = await this.stage({ kind: 'zip', data, fromStore: true });
    if (!staged.ok) return staged;
    const { token, id } = staged.value;
    const pkg = this.pending.get(token)?.pkg;
    const row = this.rows.get(id);
    if (pkg === undefined || row === undefined) {
      this.cancel(token);
      return fail('NOT_FOUND', 'That extension is not installed.');
    }
    const next = pkg.manifest;
    const more = escalation(next, {
      approved: row.approved,
      origins: row.manifest.network.origins,
    });
    const required = new Set<Capability>(next.capabilities.required);
    if (more.newCapabilities.some((c) => required.has(c)) || more.newOrigins.length > 0) {
      this.cancel(token);
      return ok('needs-consent');
    }
    const asked = new Set<Capability>([...required, ...next.capabilities.optional]);
    const done = await this.install(token, {
      capabilities: row.approved.filter((c) => asked.has(c)),
      origins: row.approvedOrigins.filter((o) => next.network.origins.includes(o)),
      manageOwnItems: row.manageOwnItems,
    });
    if (!done.ok) return done;
    if (keepDisabled) await this.setEnabled(id, false);
    return ok('updated');
  }

  // ---- state changes ----------------------------------------------------------------------------

  private async setStatus(id: string, status: Row['status']): Promise<Result<null>> {
    const r = this.rows.get(id);
    if (r === undefined) return fail('NOT_FOUND', 'That extension is not installed.');
    // Registry first: from this instant the router refuses it.
    this.rows.set(id, { ...r, status });
    if (status !== 'active') {
      this.deps.supervisor.stop(id, status);
      this.deps.forgetRouter(id);
    }
    const saved = await this.deps.admin('setStatus', { id, status });
    if (!saved.ok) {
      await this.refresh();
      return fail('VALIDATION_FAILED', saved.error.message);
    }
    this.deps.onChanged();
    return ok(null);
  }

  /**
   * After the app was updated (or an older one is run on newer data), switches off what no longer
   * fits it, so it never starts. Development copies are left alone: their maker is trying them.
   */
  async disableIncompatible(): Promise<string[]> {
    const off: string[] = [];
    for (const [id, r] of this.rows) {
      if (r.dev || r.status !== 'active' || incompatibility(r.manifest.engines) === null) continue;
      if ((await this.setStatus(id, 'disabled')).ok) off.push(id);
    }
    return off;
  }

  setEnabled(id: string, enabled: boolean): Promise<Result<null>> {
    const row = this.rows.get(id);
    if (
      enabled &&
      row !== undefined &&
      !row.dev &&
      incompatibility(row.manifest.engines) !== null
    ) {
      return Promise.resolve(
        fail('VALIDATION_FAILED', 'This extension does not fit this version of Synqroy.'),
      );
    }
    if (enabled && this.rows.get(id)?.status === 'revoked') {
      return Promise.resolve(
        fail('VALIDATION_FAILED', 'The marketplace took this version back. Update it first.'),
      );
    }
    return this.setStatus(id, enabled ? 'active' : 'disabled');
  }
  /** Used by the supervisor when it quarantines a crashing extension. */
  quarantine(id: string): Promise<Result<null>> {
    return this.setStatus(id, 'quarantined');
  }

  async setApproval(id: string, approval: Approval): Promise<Result<null>> {
    const r = this.rows.get(id);
    if (r === undefined) return fail('NOT_FOUND', 'That extension is not installed.');
    const valid = checkApproval(r.manifest, approval);
    if (!valid.ok) return valid;
    this.rows.set(id, {
      ...r,
      approved: approval.capabilities,
      approvedOrigins: approval.origins,
      manageOwnItems: approval.manageOwnItems,
    });
    // Taking something away restarts the host; adding does not, so a request in progress survives.
    const narrowed =
      r.approved.some((c) => !approval.capabilities.includes(c)) ||
      r.approvedOrigins.some((o) => !approval.origins.includes(o)) ||
      (r.manageOwnItems && !approval.manageOwnItems);
    if (narrowed) {
      this.deps.supervisor.stop(id, 'permissions changed');
      this.deps.forgetRouter(id);
    }
    const saved = await this.deps.admin('setApproval', {
      id,
      approved: [...approval.capabilities],
      origins: [...approval.origins],
      manageOwnItems: approval.manageOwnItems,
    });
    if (!saved.ok) {
      await this.refresh();
      return fail('VALIDATION_FAILED', saved.error.message);
    }
    this.deps.onChanged();
    return ok(null);
  }

  async uninstall(id: string, deleteItems: boolean): Promise<Result<{ removedItems: number }>> {
    const r = this.rows.get(id);
    if (r === undefined) return fail('NOT_FOUND', 'That extension is not installed.');
    this.rows.delete(id);
    this.deps.supervisor.stop(id, 'uninstalled');
    this.deps.forgetRouter(id);
    const res = await this.deps.admin('uninstall', { id, deleteItems });
    await rm(join(this.deps.root, id), { recursive: true, force: true });
    await this.refresh();
    return res.ok
      ? ok(res.value as { removedItems: number })
      : fail('VALIDATION_FAILED', res.error.message);
  }

  /** Re-installs the version that was kept at the last update, never with more permission. */
  async rollback(id: string): Promise<Result<{ version: string }>> {
    const r = this.rows.get(id);
    if (r === undefined) return fail('NOT_FOUND', 'That extension is not installed.');
    const prev = await this.previousVersion(id);
    if (prev === undefined)
      return fail('VALIDATION_FAILED', 'There is no earlier version to go back to.');
    const loaded = await loadFolder(versionDir(this.deps.root, id, prev), {
      dev: r.dev,
      appVersion: this.deps.appVersion,
    });
    if (!loaded.ok) return fail('VALIDATION_FAILED', loaded.error.message);
    const m = loaded.value.manifest;
    const allowed = new Set<Capability>([...m.capabilities.required, ...m.capabilities.optional]);
    const approved = r.approved.filter((c) => allowed.has(c));
    const origins = r.approvedOrigins.filter((o) => m.network.origins.includes(o));
    this.deps.supervisor.stop(id, 'rolling back');
    this.deps.forgetRouter(id);
    const saved = await this.deps.admin('install', {
      id,
      version: m.version,
      dev: r.dev,
      source: 'rollback',
      // The marketplace knows a copy by its package, not by the unpacked folder.
      sha256: (await this.packageHashes())[`${id}@${m.version}`] ?? loaded.value.sha256,
      approved,
      manageOwnItems: r.manageOwnItems,
      approvedOrigins: origins,
      manifest: m,
      mountName: m.contributes.mount?.displayName ?? null,
    });
    if (!saved.ok) return fail('VALIDATION_FAILED', saved.error.message);
    await pruneVersions(this.deps.root, id, [m.version, r.version]);
    await this.refresh();
    return ok({ version: m.version });
  }

  private async packageHashes(): Promise<Record<string, string>> {
    const path = join(this.deps.root, 'package-hashes.json');
    const text = await readFile(path, 'utf8').catch(() => '{}');
    return JSON.parse(text) as Record<string, string>;
  }

  private async rememberPackage(id: string, version: string, sha256: string): Promise<void> {
    const all = { ...(await this.packageHashes()), [`${id}@${version}`]: sha256 };
    await writeFile(join(this.deps.root, 'package-hashes.json'), JSON.stringify(all));
  }

  private async previousVersion(id: string): Promise<string | undefined> {
    const { readdir } = await import('node:fs/promises');
    const cur = this.rows.get(id)?.version;
    try {
      const names = (await readdir(join(this.deps.root, id))).filter(
        (n) => n !== cur && !n.includes('.tmp-'),
      );
      return names.sort().at(-1);
    } catch {
      return undefined;
    }
  }

  async audit(id: string): Promise<unknown[]> {
    const r = await this.deps.admin('audit', { id });
    return r.ok ? (r.value as { entries: unknown[] }).entries : [];
  }

  // ---- view for the UI --------------------------------------------------------------------------

  /** The package's own text files. The renderer shows them as plain text, never as HTML. */
  async docs(id: string): Promise<{ readme: string; changelog: string }> {
    const r = this.rows.get(id);
    const read = async (name: string): Promise<string> => {
      if (r === undefined) return '';
      const path = join(versionDir(this.deps.root, id, r.version), name);
      const text = await readFile(path, 'utf8').catch(() => '');
      return text.slice(0, 20_000);
    };
    return { readme: await read('README.md'), changelog: await read('CHANGELOG.md') };
  }

  info(id: string): ExtensionInfoDto | undefined {
    const r = this.rows.get(id);
    if (r === undefined) return undefined;
    const m = r.manifest;
    const rt = this.deps.supervisor.stateOf(id);
    return {
      id,
      name: m.displayName,
      version: r.version,
      description: m.description,
      about: aboutOf(m),
      status: r.status,
      dev: r.dev,
      incompatible: incompatibility(m.engines),
      runtime: rt ?? (r.status === 'quarantined' ? 'quarantined' : 'stopped'),
      approved: r.approved,
      required: m.capabilities.required,
      optional: m.capabilities.optional,
      origins: m.network.origins,
      approvedOrigins: r.approvedOrigins,
      manageOwnItems: r.manageOwnItems,
      mountDirectoryId: r.mountDirectoryId,
      previousVersion: this.previous.get(id) ?? null,
      contributes: {
        commands: m.contributes.commands.map((c) => ({ id: c.id, title: c.title })),
        statusItems: m.contributes.statusBar.length,
        views: m.contributes.views.length,
      },
      stats: {
        memoryMb: this.deps.memoryMb?.(id) ?? null,
        inFlight: this.deps.inFlight?.(id) ?? 0,
        crashes: r.crashes.length,
      },
    };
  }

  list(): ExtensionInfoDto[] {
    return [...this.rows.keys()].sort().flatMap((id) => {
      const i = this.info(id);
      return i === undefined ? [] : [i];
    });
  }

  /** Reads a file of the installed package (worker bundle) for diagnostics. */
  async readPackageFile(id: string, rel: string): Promise<Buffer | undefined> {
    const r = this.rows.get(id);
    if (r === undefined || rel.includes('..')) return undefined;
    try {
      return await readFile(join(versionDir(this.deps.root, id, r.version), ...rel.split('/')));
    } catch {
      return undefined;
    }
  }
}
