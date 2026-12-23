/** Puts the web app together: database, account, assistant, reminders, then the screens. */
import { AccountController } from '@synqroy/app/control/account';
import { handleAccountIpc } from '@synqroy/app/control/accountIpc';
import { startAlerts, type AlertsController } from '@synqroy/app/control/alerts';
import { AssistantController } from '@synqroy/app/control/assistant';
import { GcalController } from '@synqroy/app/control/gcal';
import { handleGcalIpc } from '@synqroy/app/control/gcalIpc';
import { GmailController } from '@synqroy/app/control/gmail';
import { handleGmailIpc } from '@synqroy/app/control/gmailIpc';
import { handleAssistantIpc } from '@synqroy/app/control/assistantIpc';
import viewBootstrap from '@synqroy/app/view-bootstrap?raw';
import { createBridge, type WebBridge } from './bridge.js';
import { dataClient, type WorkerLike } from './dataClient.js';
import {
  extensionsDomain,
  installedList,
  viewPages,
  webPlatform,
  WebRuntime,
} from './extensions.js';
import { hostFrame } from './hostFrame.js';
import { secretCipher, storedKey } from './platform/cipher.js';
import { loadFiles } from './platform/files.js';
import { screen } from './screens.js';
import { openLink, pickPackageFile, saveFile, shell } from './shell.js';
import { gcalTokenStore, redirectGcal, returnedGcal } from './gcal.js';
import { redirectSignIn, returnPath, returned } from './signIn.js';
import { sessionStore, textStore } from './stores.js';

const WELCOMED = 'synqroy.welcomed';

function browserName(agent: string): string {
  if (agent.includes('Edg/')) return 'Edge';
  if (agent.includes('Firefox/')) return 'Firefox';
  if (agent.includes('Chrome/')) return 'Chrome';
  return agent.includes('Safari/') ? 'Safari' : 'Browser';
}

/** One tab owns the database; a second one waits for it to close. */
async function ownTheDatabase(root: HTMLElement): Promise<void> {
  const hold = (options: LockOptions): Promise<boolean> =>
    new Promise((resolve) => {
      void navigator.locks.request('synqroy', options, (lock) => {
        resolve(lock !== null);
        // Held until the tab closes.
        return lock === null ? undefined : new Promise<never>(() => undefined);
      });
    });
  if (await hold({ ifAvailable: true })) return;
  screen(root, 'Synqroy is open in another tab', 'Close that tab and this one will carry on.');
  await hold({});
}

/** The first thing a new visitor sees, and where a failed sign-in lands. */
function welcome(
  root: HTMLElement,
  controller: AccountController,
  problem: string | undefined,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const skip = {
      label: 'Continue without an account',
      run: () => {
        localStorage.setItem(WELCOMED, '1');
        resolve();
      },
    };
    const signIn = {
      label: 'Sign in or create account',
      primary: true,
      run: () => {
        void controller.signIn(location.origin).catch((e: unknown) => {
          screen(root, 'Could not sign in', e instanceof Error ? e.message : String(e), [skip]);
        });
      },
    };
    screen(
      root,
      'Welcome to Synqroy',
      problem ?? 'Sign in to see the same calendar here and in the desktop app.',
      [signIn, skip],
    );
  });
}

const RETURN_TO = 'synqroy.returnTo';
const AUTO_TRIED = 'synqroy.autoSignIn';
/** The web app's own address for a signed-in person: `/user/<name>/calendar`. */
const CALENDAR_PAGE = /^\/user\/[^/]+\/calendar$/;

export async function boot(root: HTMLElement, worker: WorkerLike): Promise<void> {
  const zone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;
  await ownTheDatabase(root);
  screen(root, 'Synqroy', 'Opening your calendar…');

  // Filled in below; the data worker and controllers can call before everything exists.
  const late: {
    web?: WebBridge;
    account?: AccountController;
    alerts?: AlertsController;
    extensions?: WebRuntime;
    gcal?: GcalController;
    gmail?: GmailController;
  } = {};
  const data = dataClient(worker, (batch) => {
    late.web?.changed(batch);
    late.alerts?.onChange(batch);
    late.extensions?.onChange(batch);
    late.gcal?.onChange();
    late.account?.poke();
  });
  await data.start(zone());

  const controller = new AccountController({
    call: (channel, params) => data.call(channel, params),
    session: sessionStore(localStorage),
    authorize: redirectSignIn(sessionStorage, location.origin, (url) => {
      // Signing in leaves this page; the way back is kept for when it returns.
      sessionStorage.setItem(RETURN_TO, location.pathname + location.search);
      location.assign(url);
    }),
    deviceName: `${browserName(navigator.userAgent)} (web)`,
    platform: 'web',
    defaultServer: location.origin,
    onState: (state) => {
      late.web?.emit({ type: 'account', payload: state });
    },
  });
  late.account = controller;

  const aiData = (op: string, args: Record<string, unknown>) => data.call('xhost.ai', { op, args });
  const assistant = new AssistantController({
    data: aiData,
    api: () => controller.api(),
    account: () => controller.userId(),
    store: textStore(localStorage, 'synqroy.assistant'),
    zone,
    emit: (event) => {
      late.web?.emit({ type: 'assistant', payload: event });
    },
    notify: (title, body) => {
      if (Notification.permission === 'granted') new Notification(title, { body });
    },
  });

  const gcal = new GcalController({
    data: (op, args) => data.call('xhost.gcal', { op, args }),
    server: () => controller.state().server,
    ...redirectGcal(
      sessionStorage,
      () => location.pathname + location.search,
      (url) => {
        location.assign(url);
      },
    ),
    token: gcalTokenStore(localStorage, secretCipher(storedKey())),
    emit: (state) => {
      late.web?.emit({ type: 'gcal', payload: state });
    },
  });
  late.gcal = gcal;
  const gmail = new GmailController({
    data: (op, args) => data.call('xhost.gmail', { op, args }),
    server: () => controller.state().server,
    ...redirectGcal(
      sessionStorage,
      () => location.pathname + location.search,
      (url) => {
        location.assign(url);
      },
      'gmail',
    ),
    token: gcalTokenStore(localStorage, secretCipher(storedKey()), 'gmail'),
    ai: () => controller.api(),
    emit: (state) => {
      late.web?.emit({ type: 'gmail', payload: state });
    },
  });
  late.gmail = gmail;

  const openItem = (id: string): void => {
    window.focus();
    late.web?.emit({ type: 'open-item', payload: id });
  };
  const notify = (title: string, body: string, onClick?: () => void): void => {
    if (Notification.permission !== 'granted') return;
    const note = new Notification(title, { body });
    if (onClick !== undefined) note.onclick = onClick;
  };
  await loadFiles();
  const extensions = new WebRuntime(
    {
      platform: webPlatform({
        server: () => controller.api(),
        createHost: ({ id, main, manager, pingEveryMs }) =>
          hostFrame(
            {
              id,
              pingEveryMs,
              code: async () => (await manager.readPackageFile(id, main))?.toString('utf8'),
            },
            document.body,
          ),
        cipher: secretCipher(storedKey()),
        notify,
        openExternal: openLink,
        // A hidden tab's timers are slowed, which would look like an extension that stopped.
        onSleep: (sleep, wake) => {
          addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') wake();
            else sleep();
          });
        },
      }),
      call: (channel, params) => data.call(channel, params),
      safeMode: false,
      server: () => controller.api(),
      openItem,
      emit: (event) => {
        late.web?.emit({ type: 'ext-ui', payload: event });
      },
    },
    pickPackageFile,
  );

  const bridge = createBridge({
    viewDocument: viewPages(extensions, viewBootstrap),
    data: (channel, params) => data.call(channel, params),
    domains: {
      account: (channel, params) =>
        handleAccountIpc(
          controller,
          channel,
          // The web app's account server is the one that served it.
          channel === 'account.signIn' ? { server: location.origin } : params,
          saveFile,
          installedList(extensions),
        ),
      assistant: (channel, params) => handleAssistantIpc(assistant, aiData, zone, channel, params),
      shell,
      window: () => Promise.resolve({ ok: true, value: {} }),
      extensions: extensionsDomain(extensions),
      gcal: (channel, params) => handleGcalIpc(gcal, channel, params),
      gmail: (channel, params) => handleGmailIpc(gmail, channel, params),
    },
  });
  late.web = bridge;
  Object.assign(window, { synqroy: bridge.bridge });

  await controller.start();
  const answer = returned(sessionStorage, new URL(location.href));
  if (location.pathname === '/callback') {
    history.replaceState(null, '', returnPath(sessionStorage.getItem(RETURN_TO)));
    sessionStorage.removeItem(RETURN_TO);
  }
  // Google Calendar's sign-in comes back to its own address, like the account's does.
  const gcalBack = returnedGcal(sessionStorage, new URL(location.href));
  const gmailBack = returnedGcal(sessionStorage, new URL(location.href), 'gmail');
  if (location.pathname === '/gcal/return') {
    history.replaceState(null, '', returnPath(gcalBack?.back ?? gmailBack?.back ?? null));
  }
  let problem: string | undefined;
  if (answer !== undefined) {
    localStorage.setItem(WELCOMED, '1');
    const { server, ...body } = answer;
    await controller.finishSignIn(server, body).catch((e: unknown) => {
      problem = e instanceof Error ? e.message : 'Signing in did not work.';
    });
  }

  const signedOut = controller.state().phase === 'signedOut';
  // On a person's own calendar page the server already knows who they are: sign in without asking.
  // Once only, so a refusal shows the welcome screen instead of going round again.
  if (signedOut && problem === undefined && CALENDAR_PAGE.test(location.pathname)) {
    if (sessionStorage.getItem(AUTO_TRIED) === null) {
      sessionStorage.setItem(AUTO_TRIED, '1');
      await controller.signIn(location.origin).catch((e: unknown) => {
        problem = e instanceof Error ? e.message : 'Signing in did not work.';
      });
    } else {
      problem = 'Signing in here did not finish. Try again.';
    }
  } else {
    sessionStorage.removeItem(AUTO_TRIED);
  }
  if (problem !== undefined || (signedOut && localStorage.getItem(WELCOMED) === null)) {
    await welcome(root, controller, problem);
  }

  // The screens ask what is installed as soon as they open. Failing here must not stop them.
  await extensions.manager.refresh().catch(() => undefined);

  const { start } = await import('@synqroy/app/ui');
  root.replaceChildren();
  start(root);
  // Joining an account with data already here needs an answer, which the account page asks for.
  if (controller.state().phase === 'choose') {
    setTimeout(() => {
      bridge.emit({ type: 'navigate', payload: 'synqroy://settings/account' });
    }, 500);
  }

  const alerts = startAlerts({
    data,
    zone,
    show: (title, body, itemId) => {
      bridge.emit({ type: 'notification' });
      notify(title, body, () => {
        if (itemId !== null) openItem(itemId);
      });
    },
  });
  // Browsers only ask when the person does something.
  window.addEventListener(
    'pointerdown',
    () => {
      if (Notification.permission === 'default') void Notification.requestPermission();
    },
    { once: true },
  );
  addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    alerts.recompute();
    controller.poke(0);
  });
  late.alerts = alerts;
  late.extensions = extensions;
  // Google Calendar: pick up a saved link, finish a sign-in that just came back, and check more
  // often while the tab is on screen.
  const watch = (): void => {
    gcal.setWatching(document.visibilityState === 'visible');
    gmail.setWatching(document.visibilityState === 'visible');
  };
  addEventListener('visibilitychange', watch);
  watch();
  void gcal
    .start()
    .then(async () => {
      if (gcalBack === undefined) return;
      bridge.emit({ type: 'navigate', payload: 'synqroy://view/gcal' });
      await gcal.completeReturn(
        { ticket: gcalBack.ticket, error: gcalBack.error, state: gcalBack.state },
        gcalBack.expected,
      );
    })
    .catch(() => undefined);
  void gmail
    .start()
    .then(async () => {
      if (gmailBack === undefined) return;
      bridge.emit({ type: 'navigate', payload: 'synqroy://view/gmail' });
      await gmail.completeReturn(
        { ticket: gmailBack.ticket, error: gmailBack.error, state: gmailBack.state },
        gmailBack.expected,
      );
    })
    .catch(() => undefined);
  // The calendar works even if extensions cannot start. What the account has installed on other
  // devices is fetched first, one at a time, so that it starts with the rest.
  extensions
    .restoreFromAccount()
    .catch(() => [])
    .then(() => extensions.start())
    .catch(() => undefined);
  setInterval(() => {
    // The next tick tries again; there is nothing for the person to do about a failure.
    assistant.tick().catch(() => undefined);
  }, 10 * 60_000);
}
