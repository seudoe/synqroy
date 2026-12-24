/**
 * Administrative operations on installations, called only by the main process (`xhost.admin`).
 * Arguments are validated here again: the main process is trusted, but a typo must not corrupt
 * the installation table.
 */
import { err, ok, domainError, type Capability, type Result } from '@synqroy/core';
import { z } from 'zod';
import type { IpcError } from '../ipc/define.js';
import type { ExtError } from '@synqroy/host/errors';
import type { InstallStatus } from '@synqroy/host/authorize';
import * as prefs from '@synqroy/host/extPrefs';
import { seedFixture } from '@synqroy/host/fixtures';
import type { DataService } from './service.js';

export const toIpc = (r: Result<unknown, ExtError>): Result<unknown, IpcError> =>
  r.ok
    ? r
    : err({
        code: r.error.code as IpcError['code'],
        message: r.error.message,
        details: r.error.details,
      });

const id = z.string().min(3).max(64);
const caps = z.array(z.string().max(40)).max(40);
const Install = z
  .object({
    id,
    version: z.string().max(40),
    dev: z.boolean(),
    source: z.string().max(40),
    sha256: z.string().length(64),
    approved: caps,
    manageOwnItems: z.boolean(),
    approvedOrigins: z.array(z.string().max(200)).max(20),
    manifest: z.unknown(),
    mountName: z.string().max(80).nullable(),
  })
  .strict();

const jobId = z.string().min(1).max(64);

const schemas = {
  /** Development profiles only: main asks for it for a new one. */
  seed: z.object({ fixture: z.unknown() }).strict(),
  jobsList: z.object({}).strict(),
  dynamicJobs: z.object({ id }).strict(),
  notificationsTake: z.object({ now: z.number() }).strict(),
  settings: z.object({ id }).strict(),
  settingUpdate: z.object({ id, key: z.string().min(1).max(100), value: z.unknown() }).strict(),
  jobPut: z
    .object({
      id,
      jobId,
      nextRunAt: z.number(),
      failures: z.number().int(),
      lastRunAt: z.number().nullable(),
    })
    .strict(),
  jobRemove: z.object({ id, jobId }).strict(),
  placeStates: z.object({ id }).strict(),
  setPlace: z
    .object({
      id,
      place: z.string().min(1).max(40),
      dirId: z.union([z.string().max(100), z.null()]),
      move: z.boolean(),
      onlyOwn: z.boolean(),
    })
    .strict(),
  get: z.object({ id }).strict(),
  install: Install,
  setStatus: z
    .object({ id, status: z.enum(['active', 'disabled', 'quarantined', 'revoked']) })
    .strict(),
  setApproval: z
    .object({
      id,
      approved: caps,
      origins: z.array(z.string().max(200)).max(20),
      manageOwnItems: z.boolean(),
    })
    .strict(),
  uninstall: z.object({ id, deleteItems: z.boolean() }).strict(),
  recordCrash: z.object({ id, at: z.number(), windowMs: z.number() }).strict(),
  audit: z.object({ id }).strict(),
  auditAdd: z
    .object({
      id,
      method: z.string().max(64),
      outcome: z.enum(['ok', 'denied', 'error']),
      code: z.string().max(40).optional(),
    })
    .strict(),
  secretPut: z
    .object({ id, key: z.string().min(1).max(256), blob: z.string().max(400_000) })
    .strict(),
  secretGet: z.object({ id, key: z.string().min(1).max(256) }).strict(),
  secretDelete: z.object({ id, key: z.string().min(1).max(256) }).strict(),
} as const;

const bad = (m: string): Result<never, ExtError> =>
  err(domainError('VALIDATION_FAILED', m) as unknown as ExtError);

export function adminOp(svc: DataService, op: string, raw: unknown): Result<unknown, ExtError> {
  if (!Object.hasOwn(schemas, op) && op !== 'list') return bad('Unknown operation.');
  const e = svc.ext;
  if (op === 'list') return ok(e.installations());
  const parsed = schemas[op as keyof typeof schemas].safeParse(raw);
  if (!parsed.success) return bad(parsed.error.issues[0]?.message ?? 'Invalid arguments.');
  const a = parsed.data as Record<string, unknown>;
  switch (op) {
    case 'seed':
      try {
        seedFixture(svc.seeder, a.fixture);
        return ok(null);
      } catch (e) {
        const message = e instanceof Error ? e.message.slice(0, 500) : 'Bad test data.';
        return err(domainError('VALIDATION_FAILED', message));
      }
    case 'dynamicJobs':
      return ok(prefs.jobsList(svc.db, String(a.id)));
    case 'notificationsTake':
      return ok(prefs.notificationsTake(svc.db, Number(a.now)));
    case 'settings':
      return ok(prefs.settingsAll(svc.db, String(a.id)));
    case 'settingUpdate':
      return prefs.settingUpdate(svc.db, String(a.id), String(a.key), a.value);
    case 'jobsList':
      return ok(e.jobs());
    case 'jobPut':
      e.jobPut(String(a.id), String(a.jobId), {
        nextRunAt: Number(a.nextRunAt),
        failures: Number(a.failures),
        lastRunAt: a.lastRunAt as number | null,
      });
      return ok(null);
    case 'jobRemove':
      e.jobRemove(String(a.id), String(a.jobId));
      return ok(null);
    case 'placeStates':
      return ok(e.placeStates(String(a.id)));
    case 'setPlace':
      return e.setPlace(String(a.id), String(a.place), {
        dirId: a.dirId as string | null,
        move: a.move === true,
        onlyOwn: a.onlyOwn === true,
      });
    case 'get':
      return ok(e.installation(String(a.id)) ?? null);
    case 'install': {
      const i = a as z.infer<typeof Install>;
      const mount =
        i.mountName === null
          ? null
          : e.provisionMount(i.id, i.mountName, i.approved as Capability[]);
      e.installationUpsert({ ...i, approved: i.approved as Capability[], mountDirectoryId: mount });
      return ok({ mountDirectoryId: mount });
    }
    case 'setStatus':
      e.setStatus(String(a.id), a.status as InstallStatus);
      return ok(null);
    case 'setApproval':
      {
        // A permission granted after install needs its grant on the extension's own folder too.
        const current = e.installation(String(a.id));
        if (typeof current?.mountDirectoryId === 'string') {
          e.provisionMount(String(a.id), String(a.id), a.approved as Capability[]);
        }
      }
      e.setApproval(
        String(a.id),
        a.approved as Capability[],
        a.origins as string[],
        a.manageOwnItems === true,
      );
      return ok(null);
    case 'uninstall':
      return ok({ removedItems: e.uninstall(String(a.id), a.deleteItems === true) });
    case 'recordCrash':
      return ok(e.recordCrash(String(a.id), Number(a.at), Number(a.windowMs)));
    case 'audit':
      return ok({ entries: e.auditList(String(a.id)) });
    case 'auditAdd':
      e.audit(
        String(a.id),
        String(a.method),
        a.outcome as 'ok' | 'denied' | 'error',
        a.code as string | undefined,
      );
      return ok(null);
    case 'secretPut':
      e.secretPut(String(a.id), String(a.key), Buffer.from(String(a.blob), 'base64'));
      return ok(null);
    case 'secretGet': {
      const b = e.secretGet(String(a.id), String(a.key));
      return ok(b === undefined ? null : Buffer.from(b).toString('base64'));
    }
    case 'secretDelete':
      e.secretDelete(String(a.id), String(a.key));
      return ok(null);
    default:
      return bad('Unknown operation.');
  }
}
