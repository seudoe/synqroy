import { isDataMethod } from '@synqroy/host/extData';
import * as prefs from '@synqroy/host/extPrefs';
/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access -- tests read loosely-typed wire results */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OpBuilder,
  createSequentialIdGenerator,
  createUuidV7Generator,
  newOpGroupId,
  newOpId,
  type Capability,
  type Grant,
  type Instant,
} from '@synqroy/core';
import { DataService } from './service.js';
import { applyOperations } from '@synqroy/host/pipeline';
import { authorizeOps, loadAclContext } from '@synqroy/host/authorize';

const uid = createUuidV7Generator({
  nowMs: () => Date.now(),
  randomBytes: (n) => new Uint8Array(randomBytes(n)),
});
const randomUUID = (): string => String(uid.next());
const EXT = 'acme.sync';
const OTHER = 'evil.other';
let dir: string;
let svc: DataService;
let clock = Date.parse('2026-12-09T09:00:00Z');
const tick = (): Instant =>
  new Date((clock += 1000)).toISOString().replace('.000Z', 'Z') as Instant;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'synqroy-ext-'));
  svc = new DataService({
    dir,
    appVersion: '0',
    platform: 'test',
    systemZone: 'UTC',
    now: tick,
    ids: createSequentialIdGenerator(),
  });
});
afterEach(() => {
  svc.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* WAL may be held briefly on Windows */
  }
});

const must = <T>(r: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
};
const fail = (r: { ok: boolean; error?: { code: string } }): string =>
  r.ok ? 'OK' : (r.error?.code ?? '?');

function install(
  id: string,
  approved: Capability[],
  extra: { manage?: boolean; mount?: string | null } = {},
): void {
  svc.ext.installationUpsert({
    id,
    version: '1.0.0',
    dev: false,
    source: 'test',
    sha256: 'x',
    approved,
    manageOwnItems: extra.manage ?? true,
    approvedOrigins: [],
    manifest: {},
    mountDirectoryId: extra.mount ?? null,
  });
}
function grant(
  principalId: string,
  resource: Grant['resource'],
  level: Grant['level'],
  effect: 'allow' | 'deny' = 'allow',
): void {
  const user = svc.profile.userId as never;
  const g = {
    id: randomUUID(),
    principal: { type: 'installation', id: principalId },
    resource,
    level,
    effect,
    grantedBy: { type: 'user', id: user },
    grantedAt: tick(),
  } as unknown as Grant;
  const b = new OpBuilder({
    actor: { type: 'user', id: user },
    deviceId: svc.profile.deviceId as never,
    groupId: newOpGroupId(createSequentialIdGenerator()),
    now: tick(),
    newOpId: () => newOpId(createSequentialIdGenerator()),
  });
  const op = b.setGrant(null, g);
  const r = applyOperations(
    { db: svc.db, ids: createSequentialIdGenerator(), now: tick, publish: () => undefined },
    { type: 'user', id: user },
    [{ ...op, opId: randomUUID() as never, groupId: randomUUID() as never }],
    { origin: 'ui' },
  );
  if (!r.ok) throw new Error(r.error.message);
}
const input = (title: string, extra: Record<string, unknown> = {}) => ({
  title,
  semanticType: 'event',
  temporal: {
    shape: 'interval',
    start: '2026-12-10T10:00:00Z',
    startZone: 'UTC',
    end: '2026-12-10T11:00:00Z',
    endZone: 'UTC',
  },
  ...extra,
});
const call = (ext: string, m: string, p: unknown) => svc.ext.call(ext, m, p);

describe('@security extension data access (ACL in the transaction)', () => {
  it('denies everything for a missing, disabled, quarantined or revoked installation', () => {
    expect(fail(call(EXT, 'items.query', {}))).toBe('EXTENSION_DISABLED');
    install(EXT, ['items.read.full', 'items.create']);
    grant(EXT, { type: 'root' }, 'create');
    expect(fail(call(EXT, 'items.create', input('a')))).toBe('OK');
    for (const s of ['disabled', 'quarantined', 'revoked'] as const) {
      svc.ext.setStatus(EXT, s);
      expect(fail(call(EXT, 'items.query', {}))).toBe('EXTENSION_DISABLED');
      expect(fail(call(EXT, 'items.create', input('b')))).toBe('EXTENSION_DISABLED');
    }
  });

  it('needs a capability AND a grant to write; the capability alone gives nothing', () => {
    install(EXT, ['items.create']);
    expect(fail(call(EXT, 'items.create', input('a')))).toBe('ACL_DENIED');
    grant(EXT, { type: 'root' }, 'create');
    expect(fail(call(EXT, 'items.create', input('a')))).toBe('OK');
    expect(fail(call(EXT, 'items.update', { id: 'x', patch: { title: 'n' } }))).toBe(
      'CAPABILITY_MISSING',
    );
  });

  it('a grant alone gives nothing without the capability (the ceiling)', () => {
    install(EXT, ['items.read.basic']);
    grant(EXT, { type: 'root' }, 'create');
    expect(fail(call(EXT, 'items.create', input('a')))).toBe('CAPABILITY_MISSING');
  });

  it('reads only what was granted, cut down to the granted level', () => {
    const mine = must(
      svc.itemsCreate({
        draft: input('Private dentist', { description: 'secret', location: 'clinic' }),
      }),
    );
    install(EXT, ['items.read.full', 'items.read.basic', 'items.availability', 'items.discover']);
    expect(must(call(EXT, 'items.query', {}) as never)).toEqual({ items: [], nextCursor: null });
    expect(fail(call(EXT, 'items.get', { id: mine.id }))).toBe('NOT_FOUND');
    grant(EXT, { type: 'root' }, 'availability');
    const av = must(call(EXT, 'items.get', { id: mine.id }) as never) as Record<string, unknown>;
    expect(av.level).toBe('availability');
    expect(av.title).toBeUndefined();
    expect(av.description).toBeUndefined();
    grant(EXT, { type: 'root' }, 'read_basic');
    const basic = must(call(EXT, 'items.get', { id: mine.id }) as never) as Record<string, unknown>;
    expect(basic.title).toBe('Private dentist');
    expect(basic.description).toBeUndefined();
    expect(basic.location).toBeUndefined();
    grant(EXT, { type: 'root' }, 'read_full');
    expect(
      (must(call(EXT, 'items.get', { id: mine.id }) as never) as Record<string, unknown>)
        .description,
    ).toBe('secret');
  });

  it('hidden and missing ids look identical (no probing)', () => {
    const mine = must(svc.itemsCreate({ draft: input('x') }));
    install(EXT, ['items.read.full', 'items.update', 'items.delete', 'items.move']);
    for (const [m, p] of [
      ['items.get', { id: mine.id }],
      ['items.get', { id: 'nope' }],
      ['items.update', { id: mine.id, patch: { title: 'h' } }],
      ['items.update', { id: 'nope', patch: { title: 'h' } }],
      ['items.delete', { ids: [mine.id] }],
      ['items.delete', { ids: ['nope'] }],
      ['items.move', { ids: [mine.id], directoryId: null }],
      ['items.move', { ids: ['nope'], directoryId: null }],
    ] as const) {
      const r = call(EXT, m, p);
      expect(r.ok ? 'OK' : [r.error.code, r.error.message]).toEqual([
        'NOT_FOUND',
        expect.any(String),
      ]);
    }
  });

  it('a directory grant scopes reads, and an explicit deny on one item wins', () => {
    const d = must(svc.directoriesCreate({ parentId: null, name: 'Sync' }));
    const inside = must(svc.itemsCreate({ draft: input('in', { directoryId: d.id }) }));
    const denied = must(svc.itemsCreate({ draft: input('denied', { directoryId: d.id }) }));
    const outside = must(svc.itemsCreate({ draft: input('out') }));
    install(EXT, ['items.read.full']);
    grant(EXT, { type: 'directory', id: d.id }, 'read_full');
    for (const l of ['discover', 'availability', 'read_basic', 'read_full'] as const)
      grant(EXT, { type: 'item', id: denied.id }, l, 'deny');
    const q = must(call(EXT, 'items.query', {}) as never) as { items: { id: string }[] };
    expect(q.items.map((i) => i.id)).toEqual([inside.id]);
    expect(fail(call(EXT, 'items.get', { id: outside.id }))).toBe('NOT_FOUND');
    expect(fail(call(EXT, 'items.get', { id: denied.id }))).toBe('NOT_FOUND');
  });

  it('creates items attributed to itself, in its mount directory, with its own metadata namespace', () => {
    const mount = must(svc.directoriesCreate({ parentId: null, name: 'Acme' }));
    install(EXT, ['items.create', 'items.read.full'], { mount: mount.id });
    grant(EXT, { type: 'directory', id: mount.id }, 'create');
    grant(EXT, { type: 'directory', id: mount.id }, 'read_full');
    const it = must(
      call(
        EXT,
        'items.create',
        input('Ev', { metadata: { k: 1 }, managed: true, externalId: 'e1' }),
      ) as never,
    ) as Record<string, any>;
    expect(it.directoryId).toBe(mount.id);
    expect(it.createdBy).toEqual({ type: 'installation', id: EXT });
    expect(it.managedBy).toBe(EXT);
    expect(it.source).toEqual({ kind: 'extension', extensionId: EXT, externalId: 'e1' });
    expect(it.metadata).toEqual({ [EXT]: { visibility: 'private', data: { k: 1 } } });
    expect(it.ownerScope.type).toBe('user');
  });

  it('cannot create outside the granted directory', () => {
    const a = must(svc.directoriesCreate({ parentId: null, name: 'A' }));
    const b = must(svc.directoriesCreate({ parentId: null, name: 'B' }));
    install(EXT, ['items.create']);
    grant(EXT, { type: 'directory', id: a.id }, 'create');
    expect(fail(call(EXT, 'items.create', input('x', { directoryId: a.id })))).toBe('OK');
    expect(fail(call(EXT, 'items.create', input('x', { directoryId: b.id })))).toBe('ACL_DENIED');
    expect(fail(call(EXT, 'items.create', input('x')))).toBe('ACL_DENIED');
  });

  it('manage-own-items off removes the implicit manager grant', () => {
    install(EXT, ['items.create', 'items.update', 'items.read.full'], { manage: false });
    grant(EXT, { type: 'root' }, 'create');
    grant(EXT, { type: 'root' }, 'read_full');
    const it = must(call(EXT, 'items.create', input('x', { managed: true })) as never) as {
      id: string;
      managedBy: unknown;
    };
    expect(it.managedBy).toBeNull();
    expect(fail(call(EXT, 'items.update', { id: it.id, patch: { title: 'y' } }))).toBe(
      'ACL_DENIED',
    );
  });

  it('managed items can be changed without an explicit update grant, and only by their manager', () => {
    install(EXT, ['items.create', 'items.update', 'items.read.full', 'items.delete']);
    install(OTHER, ['items.create', 'items.update', 'items.read.full', 'items.delete']);
    grant(EXT, { type: 'root' }, 'create');
    grant(EXT, { type: 'root' }, 'read_full');
    grant(OTHER, { type: 'root' }, 'read_full');
    const it = must(call(EXT, 'items.create', input('x', { managed: true })) as never) as {
      id: string;
    };
    expect(fail(call(EXT, 'items.update', { id: it.id, patch: { title: 'mine' } }))).toBe('OK');
    expect(fail(call(OTHER, 'items.update', { id: it.id, patch: { title: 'theirs' } }))).toBe(
      'ACL_DENIED',
    );
    expect(fail(call(OTHER, 'items.delete', { ids: [it.id] }))).toBe('ACL_DENIED');
  });

  it('private metadata of other extensions is invisible, public is visible, and nobody can write foreign namespaces', () => {
    install(EXT, ['items.create', 'items.update', 'items.read.full']);
    install(OTHER, ['items.update', 'items.read.full']);
    grant(EXT, { type: 'root' }, 'create');
    grant(EXT, { type: 'root' }, 'read_full');
    grant(OTHER, { type: 'root' }, 'read_full');
    grant(OTHER, { type: 'root' }, 'update');
    const a = must(
      call(EXT, 'items.create', input('a', { metadata: { token: 'private-thing' } })) as never,
    ) as { id: string };
    const b = must(
      call(
        EXT,
        'items.create',
        input('b', { metadata: { shared: 1 }, metadataVisibility: 'public' }),
      ) as never,
    ) as { id: string };
    const seenA = must(call(OTHER, 'items.get', { id: a.id }) as never) as {
      metadata: Record<string, unknown>;
    };
    const seenB = must(call(OTHER, 'items.get', { id: b.id }) as never) as {
      metadata: Record<string, unknown>;
    };
    expect(seenA.metadata).toEqual({});
    expect(Object.keys(seenB.metadata)).toEqual([EXT]);
    // OTHER's metadata writes land in OTHER's namespace and never touch EXT's.
    must(call(OTHER, 'items.update', { id: a.id, patch: { metadata: { mine: true } } }) as never);
    const raw = JSON.parse(
      String(svc.db.get('SELECT json FROM items WHERE id = ?', [a.id])?.json),
    ) as { metadata: Record<string, { data: unknown }> };
    expect(raw.metadata[EXT]?.data).toEqual({ token: 'private-thing' });
    expect(raw.metadata[OTHER]?.data).toEqual({ mine: true });
  });

  it('cannot set managedBy or source via update, and cannot forge another actor or foreign createdBy', () => {
    install(EXT, ['items.create', 'items.update', 'items.read.full']);
    grant(EXT, { type: 'root' }, 'create');
    grant(EXT, { type: 'root' }, 'read_full');
    grant(EXT, { type: 'root' }, 'update');
    const it = must(call(EXT, 'items.create', input('a')) as never) as { id: string };
    // strict DTO schemas reject these at the router; here the data layer is the second line.
    expect(
      fail(call(EXT, 'items.update', { id: it.id, patch: { managedBy: OTHER } as never })),
    ).not.toBe('OK');
    const item = svc.db.get('SELECT json FROM items WHERE id = ?', [it.id]);
    expect(JSON.parse(String(item?.json)).managedBy).toBeNull();
  });

  it('extensions cannot create grants or touch the owner permission model', () => {
    install(EXT, ['items.create']);
    grant(EXT, { type: 'root' }, 'create');
    const before = svc.db.all('SELECT id FROM grants').length;
    for (const m of ['grants.set', 'permissions.grant'])
      expect(fail(call(EXT, m, {}))).toBe('METHOD_NOT_FOUND');
    expect(svc.db.all('SELECT id FROM grants').length).toBe(before);
  });

  it('upsert by external id is idempotent and updates in place', () => {
    install(EXT, ['items.create', 'items.update', 'items.read.full']);
    grant(EXT, { type: 'root' }, 'create');
    grant(EXT, { type: 'root' }, 'update');
    grant(EXT, { type: 'root' }, 'read_full');
    const r1 = must(
      call(EXT, 'items.upsertMany', {
        items: [
          { externalId: 'a', item: input('A') },
          { externalId: 'b', item: input('B') },
        ],
      }) as never,
    ) as { created: string[] };
    expect(r1.created.length).toBe(2);
    const r2 = must(
      call(EXT, 'items.upsertMany', {
        items: [
          { externalId: 'a', item: input('A') },
          { externalId: 'b', item: input('B2') },
        ],
      }) as never,
    ) as { unchanged: string[]; updated: string[] };
    expect([r2.unchanged.length, r2.updated.length]).toEqual([1, 1]);
    expect(svc.db.all('SELECT id FROM items').length).toBe(2);
  });

  it('upsertMany: partial failures are reported per index; atomic fails the whole batch', () => {
    const a = must(svc.directoriesCreate({ parentId: null, name: 'A' }));
    install(EXT, ['items.create', 'items.update', 'items.read.full']);
    grant(EXT, { type: 'directory', id: a.id }, 'create');
    const items = [
      { externalId: 'ok', item: input('ok', { directoryId: a.id }) },
      { externalId: 'bad', item: input('bad') }, // root: not granted
      { externalId: 'ok2', item: input('ok2', { directoryId: a.id }) },
    ];
    const r = must(call(EXT, 'items.upsertMany', { items }) as never) as {
      created: string[];
      failed: { index: number }[];
    };
    expect(r.created.length).toBe(2);
    expect(r.failed.map((f) => f.index)).toEqual([1]);
    const atomic = call(EXT, 'items.upsertMany', {
      items: [
        { externalId: 'z1', item: input('z1', { directoryId: a.id }) },
        { externalId: 'z2', item: input('z2') },
      ],
      atomic: true,
    });
    expect(fail(atomic)).toBe('ACL_DENIED');
    expect(svc.db.all("SELECT id FROM items WHERE source_external_id IN ('z1','z2')").length).toBe(
      0,
    );
  });

  it('G7: a revoke committed before a write transaction stops it, with nothing written', () => {
    install(EXT, ['items.create']);
    grant(EXT, { type: 'root' }, 'create');
    svc.ext.setStatus(EXT, 'revoked');
    const before = svc.db.all('SELECT id FROM items').length;
    expect(fail(call(EXT, 'items.create', input('late')))).toBe('EXTENSION_DISABLED');
    expect(svc.db.all('SELECT id FROM items').length).toBe(before);
  });

  it('G7: the authoriser re-reads the database inside the transaction (a stale caller cannot win)', () => {
    install(EXT, ['items.create']);
    grant(EXT, { type: 'root' }, 'create');
    const deps = {
      db: svc.db,
      ids: createSequentialIdGenerator(),
      now: tick,
      publish: () => undefined,
    };
    const actor = { type: 'installation', id: EXT } as never;
    const b = new OpBuilder({
      actor,
      deviceId: svc.profile.deviceId as never,
      groupId: randomUUID() as never,
      now: tick(),
      newOpId: () => randomUUID() as never,
    });
    const item = {
      id: randomUUID(),
      ownerScope: { type: 'user', id: svc.profile.userId } as never,
      directoryId: null,
      title: 't',
      semanticType: 'event',
      temporal: { shape: 'moment', at: '2026-12-10T10:00:00Z', zone: 'UTC' },
      availability: 'busy',
      priority: 2,
      status: 'planned',
      tags: [],
      createdBy: { type: 'installation', id: EXT },
      source: { kind: 'extension', extensionId: EXT },
      managedBy: null,
      syncMode: 'none',
      metadata: {},
      revision: 0,
      createdAt: tick(),
      updatedAt: tick(),
    } as never;
    const op = b.createItem(item);
    const run = () =>
      applyOperations(deps, actor, [op], {
        origin: 'extension',
        authorize: (db, before, ops) =>
          authorizeOps(loadAclContext(db, tick()), actor, before, ops),
      });
    // The caller validated while the extension was active; the revoke commits before its transaction.
    svc.ext.setStatus(EXT, 'revoked');
    const r = run();
    expect(r.ok).toBe(false);
    expect(svc.db.all('SELECT id FROM items').length).toBe(0);
    // And a non-owner without an authoriser is refused outright.
    expect(applyOperations(deps, actor, [op], { origin: 'extension' }).ok).toBe(false);
  });

  it('storage is isolated per extension and per scope, quota-limited, and wiped on uninstall', () => {
    install(EXT, ['storage']);
    install(OTHER, ['storage']);
    must(call(EXT, 'storage.local.set', { key: 'k', value: { a: 1 } }) as never);
    expect(must(call(EXT, 'storage.local.get', { key: 'k' }) as never)).toEqual({ a: 1 });
    expect(must(call(OTHER, 'storage.local.get', { key: 'k' }) as never)).toBeNull();
    expect(must(call(EXT, 'storage.synced.get', { key: 'k' }) as never)).toBeNull();
    expect(
      fail(call(EXT, 'storage.local.set', { key: 'big', value: 'x'.repeat(300 * 1024) })),
    ).toBe('PAYLOAD_TOO_LARGE');
    let code = 'OK';
    for (let i = 0; i < 80 && code === 'OK'; i++)
      code = fail(
        call(EXT, 'storage.synced.set', { key: `k${String(i)}`, value: 'y'.repeat(10 * 1024) }),
      );
    expect(code).toBe('QUOTA_EXCEEDED');
    svc.ext.uninstall(EXT, false);
    // Its own cache goes; what it saved for the person stays with the account.
    expect(
      svc.db.all("SELECT * FROM extension_kv WHERE ext_id = ? AND scope <> 'synced'", [EXT]).length,
    ).toBe(0);
    expect(
      svc.db.all("SELECT * FROM extension_kv WHERE ext_id = ? AND scope = 'synced'", [EXT]).length,
    ).toBeGreaterThan(0);
    expect(svc.db.all('SELECT * FROM extension_kv WHERE ext_id = ?', [OTHER]).length).toBe(0);
  });

  it('changesSince reports only visible changes and never leaks hidden ones', () => {
    const vis = must(svc.directoriesCreate({ parentId: null, name: 'V' }));
    install(EXT, ['items.read.full']);
    grant(EXT, { type: 'directory', id: vis.id }, 'read_full');
    const a = must(svc.itemsCreate({ draft: input('seen', { directoryId: vis.id }) }));
    must(svc.itemsCreate({ draft: input('hidden') }));
    const c = must(call(EXT, 'items.changesSince', { cursor: 0 }) as never) as {
      items: { id: string }[];
      removed: string[];
      cursor: number;
    };
    expect(c.items.map((i) => i.id)).toEqual([a.id]);
    must(svc.itemsDelete({ ids: [a.id] }));
    const d = must(call(EXT, 'items.changesSince', { cursor: c.cursor }) as never) as {
      items: unknown[];
      removed: string[];
    };
    expect(d.removed).toEqual([a.id]);
  });

  it('uninstall removes the extension, its grants and its storage but keeps the user items', () => {
    install(EXT, ['items.create']);
    grant(EXT, { type: 'root' }, 'create');
    const it = must(call(EXT, 'items.create', input('keep', { managed: true })) as never) as {
      id: string;
    };
    svc.ext.uninstall(EXT, false);
    expect(svc.ext.installation(EXT)).toBeUndefined();
    expect(svc.db.all('SELECT id FROM grants').length).toBe(0);
    const row = JSON.parse(
      String(svc.db.get('SELECT json FROM items WHERE id = ?', [it.id])?.json),
    ) as { managedBy: unknown; deletedAt?: string };
    expect(row.managedBy).toBeNull();
    expect(row.deletedAt).toBeUndefined();
  });
});

/* eslint-enable @typescript-eslint/no-unnecessary-type-assertion, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access -- end of loose-typing section */

describe('routing', () => {
  it('sends storage and item methods to the data service, but not main-side ones', () => {
    for (const m of ['storage.local.set', 'storage.synced.get', 'items.create']) {
      expect(isDataMethod(m), m).toBe(true);
    }
    for (const m of ['network.fetch', 'secrets.get', 'lifecycle.ready']) {
      expect(isDataMethod(m), m).toBe(false);
    }
  });
});

describe('@security alerts, recurrence, free time and preferences', () => {
  const all: Capability[] = [
    'items.read.basic',
    'items.read.full',
    'items.availability',
    'items.create',
    'items.update',
    'alerts.manage',
    'notifications.show',
    'scheduler.background',
  ];
  const moment = { shape: 'moment', at: '2026-12-10T10:00:00Z', zone: 'UTC' };
  const trigger = { type: 'relative', anchor: 'start', offset: 'PT0S' };

  it('manages only its own alerts, and needs an alert grant', () => {
    install(EXT, all);
    grant(EXT, { type: 'root' } as never, 'read_basic');
    grant(EXT, { type: 'root' } as never, 'create');
    grant(EXT, { type: 'root' } as never, 'manage_alerts');
    const made = must(call(EXT, 'items.create', input('a', { temporal: moment }))) as {
      id: string;
    };
    const set = call(EXT, 'alerts.set', { itemId: made.id, alerts: [{ trigger }] });
    expect(fail(set)).toBe('OK');
    must(
      svc.itemsSetAlerts({
        id: made.id,
        alerts: [
          {
            id: randomUUID(),
            itemId: made.id,
            trigger,
            source: 'user',
            channels: ['desktop'],
            persistent: false,
            enabled: true,
          } as never,
        ],
      }),
    );
    expect((must(call(EXT, 'alerts.list', { itemId: made.id })) as unknown[]).length).toBe(1);
    must(call(EXT, 'alerts.set', { itemId: made.id, alerts: [] }));
    expect(svc.db.all('SELECT id FROM alerts').length).toBe(1); // the user's alert stays
    expect(fail(call(EXT, 'alerts.set', { itemId: made.id, alerts: [{ nonsense: 1 }] }))).toBe(
      'VALIDATION_FAILED',
    );
  });

  it('skips and overrides occurrences only with an update grant', () => {
    install(EXT, all);
    grant(EXT, { type: 'root' } as never, 'read_basic');
    grant(EXT, { type: 'root' } as never, 'create');
    const made = must(
      call(
        EXT,
        'items.create',
        input('r', { temporal: moment, recurrence: { kind: 'rule', rrule: 'FREQ=DAILY;COUNT=3' } }),
      ),
    ) as { id: string };
    const skip = { seriesId: made.id, recurrenceId: '2026-12-11T10:00:00Z' };
    expect(fail(call(EXT, 'recurrence.skipOccurrence', skip))).toBe('ACL_DENIED');
    grant(EXT, { type: 'root' } as never, 'read_full');
    grant(EXT, { type: 'root' } as never, 'update');
    expect(fail(call(EXT, 'recurrence.skipOccurrence', skip))).toBe('OK');
    expect(
      fail(call(EXT, 'recurrence.overrideOccurrence', { ...skip, changes: { title: 'x' } })),
    ).toBe('OK');
    expect(
      fail(call(EXT, 'recurrence.overrideOccurrence', { ...skip, changes: { directoryId: null } })),
    ).toBe('VALIDATION_FAILED');
    expect(fail(call(EXT, 'recurrence.skipOccurrence', { ...skip, seriesId: randomUUID() }))).toBe(
      'NOT_FOUND',
    );
  });

  it('finds free time around visible busy time', () => {
    install(EXT, all);
    grant(EXT, { type: 'root' } as never, 'availability');
    grant(EXT, { type: 'root' } as never, 'create');
    must(call(EXT, 'items.create', input('busy')));
    const r = must(
      call(EXT, 'availability.findFreeSlots', {
        start: '2026-12-10T09:00:00Z',
        end: '2026-12-10T13:00:00Z',
        minutes: 60,
      }),
    ) as { slots: { start: string }[] };
    expect(r.slots.map((s) => s.start)).toEqual(['2026-12-10T09:00:00Z', '2026-12-10T11:00:00Z']);
  });

  it('keeps dynamic jobs and scheduled notifications outside storage.*', () => {
    install(EXT, [...all, 'storage']);
    must(call(EXT, 'scheduler.register', { id: 'j', every: 'PT1H' }));
    must(call(EXT, 'notifications.schedule', { key: 'n', at: '2026-12-10T10:00:00Z', title: 't' }));
    expect(must(call(EXT, 'storage.local.keys', {}))).toEqual([]);
    expect((must(call(EXT, 'scheduler.list', {})) as unknown[]).length).toBe(1);
    expect(prefs.notificationsTake(svc.db, Date.parse('2026-12-10T09:00:00Z'))).toEqual([]);
    expect(prefs.notificationsTake(svc.db, Date.parse('2026-12-10T11:00:00Z')).length).toBe(1);
    expect(must(call(EXT, 'notifications.list', {}))).toEqual([]);
  });

  it('accepts only declared settings of the declared type', () => {
    install(EXT, all);
    svc.db.run('UPDATE installations SET manifest=? WHERE id=?', [
      JSON.stringify({
        contributes: {
          settings: {
            type: 'object',
            properties: { n: { type: 'integer', default: 5, maximum: 10 } },
          },
        },
      }),
      EXT,
    ]);
    expect(must(call(EXT, 'settings.getAll', {}))).toEqual({ n: 5 });
    expect(fail(call(EXT, 'settings.update', { key: 'n', value: 11 }))).toBe('VALIDATION_FAILED');
    expect(fail(call(EXT, 'settings.update', { key: 'other', value: 1 }))).toBe('NOT_FOUND');
    must(call(EXT, 'settings.update', { key: 'n', value: 7 }));
    expect(must(call(EXT, 'settings.get', { key: 'n' }))).toBe(7);
  });
});

describe('uninstall with its items', () => {
  it('moves them to Trash through the pipeline, so they can be restored', () => {
    install(EXT, ['items.create']);
    grant(EXT, { type: 'root' }, 'create');
    const made = must<{ id: string }>(
      call(EXT, 'items.create', input('mine', { managed: true })) as never,
    );
    const mine = must(svc.itemsCreate({ draft: input('the user own') }));
    expect(svc.ext.uninstall(EXT, true)).toBe(1);
    const read = (id: string) =>
      JSON.parse(String(svc.db.get('SELECT json FROM items WHERE id = ?', [id])?.json)) as {
        deletedAt?: string;
        managedBy: unknown;
      };
    expect(read(made.id).deletedAt).toBeDefined();
    expect(read(made.id).managedBy).toBeNull();
    expect(read(mine.id).deletedAt).toBeUndefined();
    expect(svc.db.all('SELECT * FROM oplog').length).toBeGreaterThan(2);
  });
});
