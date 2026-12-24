/** The renderer-facing `extensions.*` channels, answered by main. Params are already validated. */
import type { Capability } from '@synqroy/core';
import type { DevRequest } from '@synqroy/app/ipc/contract';
import type { IpcResult } from '@synqroy/app/ipc/define';
import type { Approval } from './installer.js';
import type { ExtensionRuntime } from './runtime.js';
import type { ExtensionStore } from './store.js';

interface Failure {
  readonly code: string;
  readonly message: string;
}
const reply = (
  r: { ok: true; value: unknown } | { ok: false; error: Failure },
): IpcResult<unknown> =>
  r.ok
    ? { ok: true, value: r.value ?? {} }
    : {
        ok: false,
        error: {
          code: r.error.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'VALIDATION_FAILED',
          message: r.error.message,
        },
      };

interface ApprovalParams {
  readonly capabilities: string[];
  readonly origins: string[];
  readonly manageOwnItems: boolean;
}
const approvalOf = (p: ApprovalParams): Approval => ({
  capabilities: p.capabilities as Capability[],
  origins: p.origins,
  manageOwnItems: p.manageOwnItems,
});

/** The server's refusals and being offline are told to the person as they are. */
async function handleStore(
  store: ExtensionStore,
  channel: string,
  params: unknown,
): Promise<IpcResult<unknown>> {
  const p = params as {
    id: string;
    q: string;
    category: string;
    sort: string;
    stars: number;
    text: string;
    check?: boolean;
  };
  try {
    switch (channel) {
      case 'extensions.storeSearch':
        return { ok: true, value: await store.api().marketSearch(p) };
      case 'extensions.storeDetail':
        return { ok: true, value: await store.api().marketDetail(p.id) };
      case 'extensions.storeInstall': {
        const r = await store.stage(p.id);
        return reply(r.ok ? { ok: true, value: { pending: r.value } } : r);
      }
      case 'extensions.storeReview':
        await store.api().marketReview(p.id, p.stars, p.text);
        return { ok: true, value: {} };
      case 'extensions.storeRemoveReview':
        await store.api().marketRemoveReview(p.id);
        return { ok: true, value: {} };
      default:
        if (p.check === true) await store.check();
        return { ok: true, value: store.status() };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = (error as { status?: number }).status === 404 ? 'NOT_FOUND' : 'VALIDATION_FAILED';
    return { ok: false, error: { code, message } };
  }
}

export async function handleExtensionsIpc(
  runtime: ExtensionRuntime,
  channel: string,
  params: unknown,
): Promise<IpcResult<unknown>> {
  const m = runtime.manager;
  const p = params as ApprovalParams & {
    kind: 'zip' | 'folder';
    token: string;
    id: string;
    enabled: boolean;
    deleteItems: boolean;
    command: string;
    args?: string[];
    promptId: string;
    value: unknown;
    key: string;
    viewId: string;
    path: string;
    message: unknown;
  };
  switch (channel) {
    case 'extensions.list':
      return { ok: true, value: m.list() };
    case 'extensions.dev':
      try {
        return { ok: true, value: { panel: await runtime.devControl(params as DevRequest) } };
      } catch (error) {
        // A broken mock file is the usual cause.
        return reply({ ok: false, error: { code: 'VALIDATION_FAILED', message: String(error) } });
      }
    case 'extensions.pickPackage': {
      const r = await runtime.pickPackage(p.kind);
      return reply(r.ok ? { ok: true, value: { pending: r.value } } : r);
    }
    case 'extensions.install': {
      const r = await m.install(p.token, approvalOf(p));
      if (r.ok) {
        runtime.store.installed(p.token, r.value.id);
        runtime.installed(r.value.id, r.value.previousVersion !== null);
        void runtime.reportInstalls(r.value.id);
      }
      return reply(r);
    }
    case 'extensions.cancelPending':
      m.cancel(p.token);
      return { ok: true, value: {} };
    case 'extensions.setEnabled': {
      const r = await m.setEnabled(p.id, p.enabled);
      if (r.ok) void runtime.reportInstalls(p.id);
      return reply(r);
    }
    case 'extensions.setApproval': {
      const r = await m.setApproval(p.id, approvalOf(p));
      runtime.permissionsChanged();
      if (r.ok) void runtime.reportInstalls(p.id);
      return reply(r);
    }
    case 'extensions.uninstall': {
      const r = await m.uninstall(p.id, p.deleteItems);
      if (r.ok) void runtime.forgetInstall(p.id);
      return reply(r);
    }
    case 'extensions.rollback': {
      const back = await m.rollback(p.id);
      // The earlier version may have been taken back too.
      if (back.ok) void runtime.store.check();
      return reply(back);
    }
    case 'extensions.audit':
      return { ok: true, value: { entries: await m.audit(p.id) } };
    case 'extensions.docs':
      return { ok: true, value: await m.docs(p.id) };
    case 'extensions.ui':
      return { ok: true, value: runtime.contributions.snapshot() };
    case 'extensions.answer': {
      const value = p.value as string | null;
      return { ok: true, value: { accepted: runtime.contributions.answer(p.promptId, value) } };
    }
    case 'extensions.settings':
      return reply(await runtime.settings(p.id));
    case 'extensions.places':
      return reply(await runtime.places());
    case 'extensions.setPlace':
      return reply(
        await runtime.setPlace(
          p.id,
          (params as { place: string }).place,
          (params as { dirId: string | null }).dirId,
          (params as { move: boolean }).move,
          (params as { onlyOwn: boolean }).onlyOwn,
        ),
      );
    case 'extensions.setSetting':
      return reply(await runtime.setSetting(p.id, p.key, p.value));
    case 'extensions.icon':
      return { ok: true, value: await runtime.icon(p.id) };
    case 'extensions.viewIcon':
      return { ok: true, value: { dataUrl: await runtime.viewIcon(p.id, p.path) } };
    case 'extensions.openView':
      return { ok: true, value: { opened: runtime.openView(p.id, p.viewId) } };
    case 'extensions.closeView':
      runtime.closeView(p.id, p.viewId);
      return { ok: true, value: {} };
    case 'extensions.viewRequest':
      return reply(await runtime.viewRequest(p.id, p.viewId, p.message));
    case 'extensions.runCommand':
      return { ok: true, value: { ran: await runtime.runCommand(p.id, p.command, p.args) } };
    case 'extensions.storeSearch':
    case 'extensions.storeDetail':
    case 'extensions.storeInstall':
    case 'extensions.storeReview':
    case 'extensions.storeRemoveReview':
    case 'extensions.storeStatus':
      return handleStore(runtime.store, channel, params);
    default:
      return {
        ok: false,
        error: { code: 'IPC_FORBIDDEN', message: 'This request is not allowed.' },
      };
  }
}
