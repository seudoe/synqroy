import type { Result } from '@synqroy/core';
import { methodsOf, type IpcError, type IpcResult } from '../ipc/define.js';
import { contract } from '../ipc/contract.js';
import type { DataService } from './service.js';
import { adminOp, toIpc } from './extAdmin.js';
import { captureOp } from './captureData.js';
import { gcalOp } from './gcalData.js';
import { gmailOp } from './gmailData.js';
import { syncOp } from './syncData.js';
import { assistantOp } from './assistantOps.js';

export type Handler = (params: never) => IpcResult<unknown>;

/** Domains the main process answers itself; everything else goes to the data service. */
export const MAIN_DOMAINS: ReadonlySet<string> = new Set([
  'account',
  'shell',
  'assistant',
  'capture',
  'window',
  'extensions',
  'gcal',
  'gmail',
]);

/** Domains that exist in the contract but are never reachable from the renderer. */
export const INTERNAL_DOMAINS: ReadonlySet<string> = new Set(['xhost']);

/** Channel → data-service implementation. Every non-main contract method must appear here (tested). */
export function buildHandlers(
  svc: DataService,
): Record<string, (params: never) => Result<unknown, IpcError>> {
  const h = (fn: (p: never) => IpcResult<unknown>): ((params: never) => IpcResult<unknown>) => fn;
  return {
    'profile.get': h(() => svc.profileGet()),
    'xhost.call': h((p: { extensionId: string; method: string; params: unknown }) =>
      toIpc(svc.ext.call(p.extensionId, p.method, p.params)),
    ),
    'xhost.sync': h((p: { op: string; args: unknown }) => ({
      ok: true,
      value: syncOp(svc.sync, p.op, p.args),
    })),
    'xhost.ai': h((p: { op: string; args: unknown }) => assistantOp(svc, p.op, p.args)),
    'xhost.capture': h((p: { op: string; args: unknown }) => captureOp(svc, p.op, p.args)),
    'xhost.gcal': h((p: { op: string; args: unknown }) => gcalOp(svc, p.op, p.args)),
    'xhost.gmail': h((p: { op: string; args: unknown }) => gmailOp(svc, p.op, p.args)),
    'xhost.admin': h((p: { op: string; args: unknown }) => toIpc(adminOp(svc, p.op, p.args))),
    'directories.list': h((p: Parameters<DataService['directoriesList']>[0]) =>
      svc.directoriesList(p),
    ),
    'directories.create': h((p: Parameters<DataService['directoriesCreate']>[0]) =>
      svc.directoriesCreate(p),
    ),
    'directories.rename': h((p: Parameters<DataService['directoriesRename']>[0]) =>
      svc.directoriesRename(p),
    ),
    'directories.move': h((p: Parameters<DataService['directoriesMove']>[0]) =>
      svc.directoriesMove(p),
    ),
    'directories.patch': h((p: Parameters<DataService['directoriesPatch']>[0]) =>
      svc.directoriesPatch(p),
    ),
    'directories.delete': h((p: Parameters<DataService['directoriesDelete']>[0]) =>
      svc.directoriesDelete(p),
    ),
    'directories.restore': h((p: Parameters<DataService['directoriesRestore']>[0]) =>
      svc.directoriesRestore(p),
    ),
    'items.window': h((p: Parameters<DataService['itemsWindow']>[0]) => svc.itemsWindow(p)),
    'items.get': h((p: Parameters<DataService['itemsGet']>[0]) => svc.itemsGet(p)),
    'items.create': h((p: Parameters<DataService['itemsCreate']>[0]) => svc.itemsCreate(p)),
    'items.update': h((p: Parameters<DataService['itemsUpdate']>[0]) => svc.itemsUpdate(p)),
    'items.copy': h((p: Parameters<DataService['itemsCopy']>[0]) => svc.itemsCopy(p)),
    'items.setHidden': h((p: Parameters<DataService['itemsSetHidden']>[0]) =>
      svc.itemsSetHidden(p),
    ),
    'items.move': h((p: Parameters<DataService['itemsMove']>[0]) => svc.itemsMove(p)),
    'items.delete': h((p: Parameters<DataService['itemsDelete']>[0]) => svc.itemsDelete(p)),
    'items.restore': h((p: Parameters<DataService['itemsRestore']>[0]) => svc.itemsRestore(p)),
    'items.setAlerts': h((p: Parameters<DataService['itemsSetAlerts']>[0]) =>
      svc.itemsSetAlerts(p),
    ),
    'items.editOccurrence': h((p: Parameters<DataService['itemsEditOccurrence']>[0]) =>
      svc.itemsEditOccurrence(p),
    ),
    'items.cancelOccurrence': h((p: Parameters<DataService['itemsCancelOccurrence']>[0]) =>
      svc.itemsCancelOccurrence(p),
    ),
    'items.counters': h((p: Parameters<DataService['itemsCounters']>[0]) => svc.itemsCounters(p)),
    'items.rows': h(() => svc.itemsRows()),
    'items.recent': h((p: Parameters<DataService['itemsRecent']>[0]) => svc.itemsRecent(p)),
    'ops.undo': h((p: Parameters<DataService['opsUndo']>[0]) => svc.opsUndo(p)),
    'ops.redo': h((p: Parameters<DataService['opsRedo']>[0]) => svc.opsRedo(p)),
    'ops.status': h(() => svc.opsStatus()),
    'search.query': h((p: Parameters<DataService['searchQuery']>[0]) => svc.searchQuery(p)),
    'search.filterSpec': h((p: Parameters<DataService['searchFilterSpec']>[0]) =>
      svc.searchFilterSpec(p),
    ),
    'settings.getAll': h(() => svc.settingsGetAll()),
    'settings.set': h((p: Parameters<DataService['settingsSet']>[0]) => svc.settingsSet(p)),
    'views.list': h(() => svc.viewsList()),
    'views.save': h((p: Parameters<DataService['viewsSave']>[0]) => svc.viewsSave(p)),
    'views.remove': h((p: Parameters<DataService['viewsRemove']>[0]) => svc.viewsRemove(p)),
    'folders.list': h(() => svc.foldersList()),
    'folders.save': h((p: Parameters<DataService['foldersSave']>[0]) => svc.foldersSave(p)),
    'folders.remove': h((p: Parameters<DataService['foldersRemove']>[0]) => svc.foldersRemove(p)),
    'alerts.upcoming': h((p: Parameters<DataService['alertsUpcoming']>[0]) =>
      svc.alertsUpcoming(p),
    ),
    'alerts.markFired': h((p: Parameters<DataService['alertsMarkFired']>[0]) =>
      svc.alertsMarkFired(p),
    ),
    'alerts.history': h((p: Parameters<DataService['alertsHistory']>[0]) => svc.alertsHistory(p)),
    'alerts.snooze': h((p: Parameters<DataService['alertsSnooze']>[0]) => svc.alertsSnooze(p)),
    'exchange.export': h((p: Parameters<DataService['exchangeExport']>[0]) =>
      svc.exchangeExport(p),
    ),
    'exchange.import': h((p: Parameters<DataService['exchangeImport']>[0]) =>
      svc.exchangeImport(p),
    ),
    'trash.list': h(() => svc.trashList()),
    'trash.purge': h((p: Parameters<DataService['trashPurge']>[0]) => svc.trashPurge(p)),
    'backups.list': h(() => svc.backupsList()),
    'backups.create': h(() => svc.backupsCreate()),
  };
}

/** Channels that have a contract entry but no handler (and the reverse). Empty when consistent. */
export function handlerGaps(handlers: Record<string, unknown>): string[] {
  const wanted = methodsOf(contract)
    .filter((m) => !MAIN_DOMAINS.has(m.domain))
    .map((m) => m.channel);
  return [
    ...wanted.filter((c) => !Object.hasOwn(handlers, c)).map((c) => `missing handler: ${c}`),
    ...Object.keys(handlers)
      .filter((c) => !wanted.includes(c))
      .map((c) => `no contract entry: ${c}`),
  ];
}
