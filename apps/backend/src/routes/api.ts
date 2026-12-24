/** Signed-in routes: account, devices, sync, extensions, job leases and files. */
import { MAX_PULL_LIMIT, MAX_PUSH_BYTES, PushRequestSchema } from '@synqroy/sync';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { eraseFiles, fileKey } from '../files.js';
import { ApiError, jsonBody, maxBody, type Env } from '../http.js';
import { pull, push } from '../sync.js';

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const FILE_QUOTA_BYTES = 1024 * 1024 * 1024;
const HEARTBEAT_MS = 25_000;
const FILE_TYPES = /^(image|audio|video|text)\/[\w.+-]+$|^application\/[\w.+-]+$/;

const sha = z.string().regex(/^[0-9a-f]{64}$/);
const extensionId = z.string().min(1).max(200);

export function apiRoutes(deps: Deps): Hono<Env> {
  const { devices, accounts, blobs, now, events } = deps;
  const app = new Hono<Env>();
  const small = maxBody(64 * 1024);

  // ---- account and devices ----------------------------------------------------------------------
  app.get('/account', async (c) => {
    const user = c.var.user;
    return c.json({
      userId: user.userId,
      email: await accounts.email(user.userId),
      storage: { usedBytes: await user.filesBytes(), quotaBytes: FILE_QUOTA_BYTES },
    });
  });
  app.get('/account/export', async (c) => {
    c.header('content-disposition', 'attachment; filename="synqroy-export.json"');
    return c.json({
      exportedAt: new Date(now()).toISOString(),
      email: await accounts.email(c.var.user.userId),
      ...(await c.var.user.exportData()),
    });
  });
  app.delete('/account', small, async (c) => {
    const b = await jsonBody(c, z.object({ confirmEmail: z.string().max(200) }));
    const userId = c.var.user.userId;
    const email = await accounts.email(userId);
    if (b.confirmEmail.trim().toLowerCase() !== email) {
      throw new ApiError(400, 'VALIDATION', 'Type the account email to confirm.');
    }
    await eraseFiles(blobs, c.var.user);
    await c.var.user.deleteEverything();
    await deps.market.forget(userId);
    await accounts.remove(userId);
    return c.json({ deleted: true });
  });
  // The arrangement of tabs, shared by the person's devices. Checked for shape only; the apps read
  // it again with their own rules, and ignore what they do not understand.
  const Container = z.object({
    id: z.string().min(1).max(160),
    views: z.array(z.string().min(1).max(160)).min(1).max(100),
  });
  const Layout = z
    .object({ sidebar: z.array(Container).max(60), panel: z.array(Container).max(60) })
    .strict();
  app.get('/layout', async (c) => c.json((await c.var.user.layout()) ?? { rev: 0, layout: null }));
  app.put('/layout', small, async (c) => {
    const b = await jsonBody(c, z.object({ layout: Layout }));
    return c.json({ rev: await c.var.user.saveLayout(b.layout) });
  });
  // Assistant conversations, so they are on every device. The apps own their shape; the server
  // never reads them. A change older than the stored one is ignored.
  const ChatId = z.string().min(1).max(100);
  const Chat = z.object({
    changedAt: z.number().int().min(0),
    data: z.looseObject({
      title: z.string().max(200),
      messages: z.array(z.unknown()).max(500),
      entries: z.array(z.unknown()).max(500),
    }),
  });
  app.get('/assistant/threads', async (c) => c.json({ threads: await c.var.user.chats() }));
  app.get('/assistant/threads/:id', async (c) => {
    const chat = await c.var.user.chat(c.req.param('id'));
    if (chat === undefined) throw new ApiError(404, 'NOT_FOUND', 'That conversation is gone.');
    return c.json(chat);
  });
  app.put('/assistant/threads/:id', maxBody(4 * 1024 * 1024), async (c) => {
    const b = await jsonBody(c, Chat);
    await c.var.user.saveChat(ChatId.parse(c.req.param('id')), b.changedAt, b.data);
    return c.json({ saved: true });
  });
  app.delete('/assistant/threads/:id', async (c) => {
    const changedAt = Number(c.req.query('at') ?? now());
    await c.var.user.saveChat(
      ChatId.parse(c.req.param('id')),
      Number.isSafeInteger(changedAt) ? changedAt : now(),
      null,
    );
    return c.json({ deleted: true });
  });
  app.post('/auth/signout', async (c) => {
    await c.var.user.revokeDevice(c.var.session.deviceId, false, now());
    return c.json({ signedOut: true });
  });

  app.get('/devices', async (c) =>
    c.json({
      current: c.var.session.deviceId,
      devices: await c.var.user.devices(),
    }),
  );
  app.patch('/devices/:id', small, async (c) => {
    const b = await jsonBody(c, z.object({ name: z.string().trim().min(1).max(60) }));
    if (!(await c.var.user.renameDevice(c.req.param('id'), b.name))) {
      throw new ApiError(404, 'NOT_FOUND', 'No such device.');
    }
    return c.json({ renamed: true });
  });
  app.delete('/devices/:id', async (c) => {
    const wipe = c.req.query('wipe') === 'true';
    if (!(await c.var.user.revokeDevice(c.req.param('id'), wipe, now()))) {
      throw new ApiError(404, 'NOT_FOUND', 'No such device.');
    }
    return c.json({ revoked: true });
  });

  // ---- sync -------------------------------------------------------------------------------------
  // Deletes what the account has synced; every device then starts again from the server.
  app.post('/sync/reset', async (c) => {
    await c.var.user.resetData();
    return c.json({ ok: true });
  });
  app.post('/sync/push', maxBody(MAX_PUSH_BYTES), async (c) => {
    const { ops } = await jsonBody(c, PushRequestSchema);
    const results = await push(c.var.user, c.var.session.deviceId, ops, now());
    if (results.some((r) => r.status !== 'rejected')) {
      events.nudge(c.var.user.userId, c.var.session.deviceId);
    }
    return c.json({ results });
  });
  const page = z.object({
    cursor: z.coerce.number().int().nonnegative().default(0),
    limit: z.coerce.number().int().min(1).max(MAX_PULL_LIMIT).default(500),
  });
  app.get('/sync/pull', async (c) => {
    const q = page.safeParse(c.req.query());
    if (!q.success) throw new ApiError(400, 'VALIDATION', 'Bad cursor.');
    const result = await pull(c.var.user, q.data.cursor, q.data.limit);
    if (result === 'resync') {
      throw new ApiError(409, 'RESYNC_REQUIRED', 'Start again from the beginning.');
    }
    if (result === 'wiped') {
      throw new ApiError(
        409,
        'ACCOUNT_RESET',
        'The account was reset; start again from the beginning.',
      );
    }
    return c.json(result);
  });
  app.get('/sync/events', (c) => {
    const { session } = c.var;
    return streamSSE(c, async (stream) => {
      const gone = (): boolean => stream.aborted;
      let wake: () => void = () => undefined;
      const pending = { changed: false };
      const off = events.listen(session.userId, session.deviceId, () => {
        pending.changed = true;
        wake();
      });
      stream.onAbort(() => {
        off();
        wake();
      });
      await stream.writeSSE({ event: 'ready', data: '' });
      while (!stream.aborted && (await devices.status(session)) === 'active') {
        if (!pending.changed) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, HEARTBEAT_MS);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
        if (gone()) break;
        await stream.writeSSE({ event: pending.changed ? 'changed' : 'ping', data: '' });
        pending.changed = false;
      }
      off();
    });
  });

  // ---- extensions -------------------------------------------------------------------------------
  app.get('/installations', async (c) =>
    c.json({ installations: await c.var.user.installations() }),
  );
  app.put('/installations/:id', small, async (c) => {
    const id = extensionId.parse(c.req.param('id'));
    const b = await jsonBody(
      c,
      z
        .object({
          version: z.string().max(40),
          name: z.string().max(100),
          enabled: z.boolean(),
          capabilities: z.array(z.string().max(60)).max(60),
          /** Which sites were approved, and whether it may manage its own items: for another device. */
          origins: z.array(z.string().max(200)).max(50).optional(),
          manageOwnItems: z.boolean().optional(),
          settings: z.record(z.string(), z.unknown()).default({}),
        })
        .strict(),
    );
    await c.var.user.putInstallation(id, b, now());
    events.nudge(c.var.user.userId, c.var.session.deviceId);
    return c.json({ saved: true });
  });
  app.delete('/installations/:id', async (c) => {
    await c.var.user.removeInstallation(c.req.param('id'));
    return c.json({ removed: true });
  });
  app.post('/jobs/lease', small, async (c) => {
    const b = await jsonBody(
      c,
      z.object({
        extensionId,
        jobId: z.string().min(1).max(100),
        intervalSec: z.number().int().positive(),
      }),
    );
    const ttl = Math.min(b.intervalSec, 3600) * 1000;
    const lease = await c.var.user.lease(
      b.extensionId,
      b.jobId,
      c.var.session.deviceId,
      now(),
      ttl,
    );
    return c.json({ granted: lease.granted, leaseUntil: new Date(lease.expiresAt).toISOString() });
  });

  // ---- files (in file storage) ------------------------------------------------------------------
  app.put('/files/:sha256', maxBody(MAX_FILE_BYTES), async (c) => {
    const hash = sha.safeParse(c.req.param('sha256'));
    const mime = c.req.header('content-type') ?? '';
    if (!hash.success || !FILE_TYPES.test(mime)) {
      throw new ApiError(400, 'VALIDATION', 'Bad file name or type.');
    }
    const user = c.var.user;
    if ((await user.file(hash.data)) !== undefined) return c.json({ stored: true });
    const bytes = Buffer.from(await c.req.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== hash.data) {
      throw new ApiError(400, 'VALIDATION', 'The file does not match its checksum.');
    }
    if ((await user.filesBytes()) + bytes.length > FILE_QUOTA_BYTES) {
      throw new ApiError(413, 'QUOTA_EXCEEDED', 'Your file storage is full.');
    }
    await blobs.put(fileKey(user.userId, hash.data), bytes);
    await user.addFile(hash.data, bytes.length, mime, now());
    return c.json({ stored: true });
  });
  app.get('/files/:sha256', async (c) => {
    const hash = sha.safeParse(c.req.param('sha256'));
    const meta = hash.success ? await c.var.user.file(hash.data) : undefined;
    if (!hash.success || meta === undefined) throw new ApiError(404, 'NOT_FOUND', 'No such file.');
    const bytes = await blobs.get(fileKey(c.var.user.userId, hash.data));
    if (bytes === undefined) throw new ApiError(404, 'NOT_FOUND', 'No such file.');
    return c.body(new Uint8Array(bytes), 200, {
      'content-type': meta.mime,
      'content-disposition': 'attachment',
      'x-content-type-options': 'nosniff',
    });
  });

  return app;
}
