/** The data service, in a worker: the same one the desktop app runs in its data process. */
import './platform/install.js';
import { buildHandlers, type Handler } from '@synqroy/app/data/handlers';
import { handleCall } from '@synqroy/app/data/rpc';
import { DataService } from '@synqroy/app/data/service';
import { prepare } from './platform/db.js';
import type { FromWorker, ToWorker } from './protocol.js';
import { APP_VERSION } from './version.js';

let handlers: Record<string, Handler> = {};
const send = (message: FromWorker): void => {
  postMessage(message);
};

addEventListener('message', (e: MessageEvent<ToWorker>) => {
  const message = e.data;
  if (message.type === 'call') {
    const result = handleCall(handlers, message.channel, message.params);
    send({ type: 'result', id: message.id, result });
    return;
  }
  void (async () => {
    try {
      await prepare();
      const service = new DataService({
        dir: '/synqroy',
        appVersion: APP_VERSION,
        platform: 'web',
        systemZone: message.zone,
        onChange: (batch) => {
          send({ type: 'change', batch });
        },
      });
      handlers = buildHandlers(service);
      send({ type: 'ready' });
    } catch (error) {
      send({
        type: 'fatal',
        message: error instanceof Error ? error.message : 'Could not open the database.',
      });
    }
  })();
});
