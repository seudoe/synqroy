/** Main process (prompt 04 §2): kept light. Lifecycle, window, tray, protocol, IPC router. */
import { AssistantController } from '@synqroy/app/control/assistant';
import { CaptureController } from '../capture/controller.js';
import { CaptureQueue } from '../capture/queue.js';
import { CaptureStore } from '../capture/store.js';
import { CaptureShell, handleCaptureIpc } from './captureShell.js';
import { VoiceShell } from './voiceShell.js';
import { handleAssistantIpc } from '@synqroy/app/control/assistantIpc';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import type { IanaZone, Instant } from '@synqroy/core';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import {
  app,
  dialog,
  BrowserWindow,
  Menu,
  Tray,
  session,
  shell,
  type WebContents,
  nativeTheme,
  Notification,
  safeStorage,
  utilityProcess,
} from 'electron';
import { hostname } from 'node:os';
import { AccountController } from '@synqroy/app/control/account';
import { fileStore } from '@synqroy/app/control/files';
import { loopbackSignIn, sessionFile } from './signIn.js';
import { GcalController } from '@synqroy/app/control/gcal';
import { handleGcalIpc } from '@synqroy/app/control/gcalIpc';
import { GmailController } from '@synqroy/app/control/gmail';
import { handleGmailIpc } from '@synqroy/app/control/gmailIpc';
import { gcalLoopback, tokenFile } from './gcalLoopback.js';
import { handleAccountIpc } from '@synqroy/app/control/accountIpc';
import { EXTENSION_SCHEME_PRIVILEGES } from '../extensions/register.js';
import { EXT_SCHEME } from '@synqroy/host/config';
import { handleExtensionsIpc } from '@synqroy/app/extensions/ipc';
import { ExtensionRuntime } from '../extensions/runtime.js';
import type { ChangeBatchDto } from '@synqroy/app/ipc/contract';
import { startAlerts, type AlertsController } from './alerts.js';
import { DataClient } from './dataClient.js';
import { SpeechEngine } from '../speech/engine.js';
import { defaultServer } from './defaultServer.js';
import { nextZoom, savedZoom, zoomShortcut, ZOOM_SETTING } from './zoom.js';
import { isolatedUserData, launchOptions, rendererQuery } from './devHost.js';
import { appIcon } from './icon.js';
import { setupUpdater } from './updater.js';
import { registerSchemePrivileges, serveRenderer } from './protocol.js';
import { registerRouter } from './router.js';
import {
  APP_URL,
  WEB_PREFERENCES,
  isAppUrl,
  isSafeExternalUrl,
  permissionAllowed,
} from './security.js';

import { localExists, prepareProfiles, requestOp } from './accountMode.js';

const APP_ID = 'app.synqroy.desktop';
const args = process.argv.slice(1);
const hasFlag = (name: string): boolean => args.includes(`--${name}`);

const safeMode = hasFlag('safe-mode');
/** Started at login the app stays in the tray, unless a person has to choose an account first. */
let startHidden = hasFlag('hidden');
const options = launchOptions(args);
const { developmentPaths, profileName } = options;
// Before the single-instance lock, so a development window can run beside the everyday app.
if (options.isolated) {
  app.setPath('userData', isolatedUserData(app.getPath('userData'), profileName));
}

registerSchemePrivileges([EXTENSION_SCHEME_PRIVILEGES]);
app.enableSandbox();
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

let mainWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let data: DataClient | undefined;
let alerts: AlertsController | undefined;
let extensions: ExtensionRuntime | undefined;
let account: AccountController | undefined;
let gcal: GcalController | undefined;
let gmail: GmailController | undefined;
let capture: CaptureShell | undefined;
let captures: CaptureController | undefined;
let voice: VoiceShell | undefined;
let speechEngine: SpeechEngine | undefined;

/** Speech on this computer; the model is fetched the first time it is wanted. */
function speech(): SpeechEngine {
  speechEngine ??= new SpeechEngine({
    root: join(app.getPath('userData'), 'speech'),
    fork: () =>
      utilityProcess.fork(join(__dirname, '..', 'speech', 'entry.cjs'), [], {
        serviceName: 'synqroy-speech',
      }),
    fetch,
    supported: ['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'].includes(
      `${process.platform}-${process.arch}`,
    ),
    log: (line) => {
      process.stderr.write(`[speech] ${line}\n`);
    },
  });
  return speechEngine;
}
let quitting = false;
let destroyTimer: NodeJS.Timeout | undefined;
let fatalMessage: string | undefined;

const getWindow = (): BrowserWindow | undefined => mainWindow;
const send = (channel: string, payload: unknown): void => {
  if (mainWindow !== undefined && !mainWindow.isDestroyed())
    mainWindow.webContents.send(channel, payload);
};

function lockDownContents(contents: WebContents): void {
  // Only the app's own pages may hand a link to the system browser. An extension host has its own
  // session; opening its links would let it send data out of the sandbox (G2).
  const mayOpen = (url: string): boolean =>
    contents.session === session.defaultSession && isSafeExternalUrl(url);
  contents.setWindowOpenHandler(({ url }) => {
    if (mayOpen(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url)) {
      event.preventDefault();
      if (mayOpen(url)) void shell.openExternal(url);
    }
  });
  // An extension view may not navigate itself anywhere after it loaded.
  contents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && event.frame?.url.startsWith('synqroy-ext:') === true) {
      event.preventDefault();
    }
  });
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

function hardenSession(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const media = 'mediaTypes' in details ? (details.mediaTypes ?? []) : [];
    callback(permissionAllowed(permission, wc.getURL(), media));
  });
  ses.setPermissionCheckHandler((_wc, permission, origin, details) =>
    permissionAllowed(
      permission,
      origin,
      details.mediaType === undefined ? [] : [details.mediaType],
    ),
  );
  ses.setDisplayMediaRequestHandler((_request, callback) => {
    callback({});
  });
  ses.on('will-download', (event) => {
    event.preventDefault();
  });
  // The app's own pages never use the network (main does). A dead proxy also stops anything an
  // extension view might try that CSP does not cover, such as WebRTC.
  void ses.setProxy({
    mode: 'fixed_servers',
    proxyRules: 'socks5://0.0.0.0:1',
    proxyBypassRules: '<-loopback>',
  });
}

/** Ctrl and + / - / 0 zoom the window, and the level is kept for next time. */
function enableZoom(win: BrowserWindow): void {
  const { webContents } = win;
  void data?.call('settings.getAll', {}).then((r) => {
    if (r.ok && !win.isDestroyed()) {
      webContents.setZoomLevel(savedZoom((r.value as Record<string, unknown>)[ZOOM_SETTING]));
    }
  });
  webContents.on('before-input-event', (event, input) => {
    const action = zoomShortcut(input, process.platform === 'darwin');
    if (action === undefined) return;
    event.preventDefault();
    const level = nextZoom(webContents.getZoomLevel(), action);
    webContents.setZoomLevel(level);
    void data?.call('settings.set', { key: ZOOM_SETTING, value: level });
  });
}

function createWindow(): BrowserWindow {
  const dark = nativeTheme.shouldUseDarkColors;
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    show: false,
    backgroundColor: dark ? '#101524' : '#ffffff',
    title: 'Synqroy',
    icon: appIcon(256),
    titleBarStyle: 'hidden',
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const }
      : {
          titleBarOverlay: {
            color: dark ? '#0b101d' : '#e3e6ed',
            symbolColor: dark ? '#e6e8eb' : '#1f2328',
            height: 40,
          },
        }),
    webPreferences: { ...WEB_PREFERENCES, preload: join(__dirname, '..', 'preload', 'index.cjs') },
  });
  lockDownContents(win.webContents);
  enableZoom(win);
  win.once('ready-to-show', () => {
    // Tests run with `--hidden-window`, which only a window with its own profile honours.
    if (options.isolated && process.argv.includes('--hidden-window')) return;
    if (!startHidden || !tray) win.show();
  });
  win.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  win.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    win.hide();
    scheduleRendererDestroy();
  });
  win.on('show', () => {
    if (destroyTimer !== undefined) clearTimeout(destroyTimer);
  });
  // Google Calendar is checked more often while the window can be seen.
  const seen = (): void => {
    const onScreen = !win.isDestroyed() && win.isVisible() && !win.isMinimized();
    gcal?.setWatching(onScreen);
    gmail?.setWatching(onScreen);
  };
  win.on('show', seen);
  win.on('hide', seen);
  win.on('minimize', seen);
  win.on('restore', seen);
  win.on('closed', () => {
    gcal?.setWatching(false);
    gmail?.setWatching(false);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason !== 'clean-exit' && !quitting) {
      win.destroy();
      mainWindow = createWindow();
    }
  });
  void win.loadURL(`${APP_URL}${rendererQuery(options)}`);
  return win;
}

/** Hidden ≥ 2 min: drop the renderer to save memory (prompt 04 §8.1); main + data service stay. */
function scheduleRendererDestroy(): void {
  if (destroyTimer !== undefined) clearTimeout(destroyTimer);
  destroyTimer = setTimeout(() => {
    if (mainWindow !== undefined && !mainWindow.isVisible()) {
      mainWindow.destroy();
      mainWindow = undefined;
    }
  }, 120_000);
}

function showMainWindow(): void {
  if (mainWindow === undefined || mainWindow.isDestroyed()) mainWindow = createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray(): void {
  tray = new Tray(appIcon(32));
  nativeTheme.on('updated', () => {
    tray?.setImage(appIcon(32));
    if (mainWindow !== undefined && !mainWindow.isDestroyed()) mainWindow.setIcon(appIcon(256));
  });
  tray.setToolTip('Synqroy');
  const menu = Menu.buildFromTemplate([
    { label: 'Open Synqroy', click: showMainWindow },
    {
      label: 'Capture…',
      click: () => {
        void capture?.start('screen');
      },
    },
    { label: 'Ask by voice…', click: () => voice?.open() },
    {
      label: 'New item',
      click: () => {
        showMainWindow();
        send('synqroy:event', { type: 'new-item' });
      },
    },
    {
      label: 'Quick add',
      click: () => {
        showMainWindow();
        send('synqroy:event', { type: 'quick-add' });
      },
    },
    { type: 'separator' },
    {
      label: 'Pause notifications for 1 hour',
      click: () => alerts?.pauseFor(3_600_000),
    },
    {
      label: 'Pause until tomorrow',
      click: () => {
        const t = new Date();
        t.setHours(24, 0, 0, 0);
        alerts?.pauseFor(t.getTime() - Date.now());
      },
    },
    { label: 'Resume notifications', click: () => alerts?.pauseFor(0) },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', showMainWindow);
}

function applyLoginItem(): void {
  // Never register a dev binary, or a throwaway e2e run, to start at login.
  if (!app.isPackaged || process.env.SYNQROY_E2E === '1') return;
  app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
}

function installMacMenu(): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
      {
        label: 'Help',
        submenu: [
          { label: 'Synqroy help', click: () => void shell.openExternal('https://example.com') },
        ],
      },
    ]),
  );
}

/** The system save dialog; false when the person cancels. */
async function saveAs(name: string, content: string): Promise<boolean> {
  const options = { defaultPath: name };
  const window = getWindow();
  const picked =
    window === undefined
      ? await dialog.showSaveDialog(options)
      : await dialog.showSaveDialog(window, options);
  if (picked.canceled || picked.filePath === '') return false;
  await writeFile(picked.filePath, content, 'utf8');
  return true;
}

/** Wires capture to the data service, the account and its windows. */
function createCapture(
  dir: string,
  client: DataClient,
  accounts: AccountController,
): { controller: CaptureController; shell: CaptureShell; settings: CaptureStore['settings'] } {
  mkdirSync(dir, { recursive: true });
  const store = new CaptureStore(join(dir, 'capture.json'), Date.now);
  let provider: string | null = null;
  let voiceOffered = true;
  const lookUpProvider = (): void => {
    void accounts
      .api()
      ?.aiInfo()
      .then((info) => {
        voiceOffered = info.voice === true;
        provider = (info.providers.find((p) => p.vision) ?? info.providers[0])?.id ?? null;
      })
      .catch(() => undefined);
  };
  const controller: CaptureController = new CaptureController({
    api: () => accounts.api(),
    data: (op, args) => client.call('xhost.capture', { op, args }),
    queue: new CaptureQueue(
      join(dir, 'capture-queue'),
      {
        available: () => safeStorage.isAsyncEncryptionAvailable(),
        encrypt: (s) => safeStorage.encryptStringAsync(s),
        decrypt: async (b) => (await safeStorage.decryptStringAsync(b)).result,
      },
      Date.now,
      randomUUID,
    ),
    store,
    context: () => ({
      now: new Date().toISOString() as Instant,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone as IanaZone,
      locale: app.getLocale(),
      weekStart: 'monday',
    }),
    onView: (view) => {
      shell.show(view);
    },
    newId: randomUUID,
  });
  const shell: CaptureShell = new CaptureShell({
    controller,
    preload: join(__dirname, '..', 'preload', 'capture.cjs'),
    provider: () => {
      lookUpProvider();
      return provider;
    },
    voice: () => accounts.api() !== undefined && (voiceOffered || speech().isReady()),
    speech: speech(),
    hear: async (audio) => {
      const api = accounts.api();
      if (api === undefined) throw new Error('Signed out.');
      return (await api.aiTranscribe(audio, 'audio/webm', true)).text;
    },
    openSignIn: () => {
      showMainWindow();
      send('synqroy:event', { type: 'navigate', payload: 'synqroy://settings/account' });
    },
    useShortcut: developmentPaths.length === 0,
    testFile: options.isolated ? process.env.SYNQROY_CAPTURE_FILE : undefined,
    report: (line) => {
      if (options.isolated) process.stderr.write(`${line}\n`);
    },
  });
  shell.register();
  setInterval(() => {
    controller.drain().catch(() => undefined);
  }, 60_000).unref();
  return { controller, shell, settings: store.settings };
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    // `synqroy --capture` from a desktop shortcut or window manager: no main window.
    if (argv.includes('--capture')) {
      void capture?.start('screen');
      return;
    }
    // `synqroy --voice`, the same for the voice assistant.
    if (argv.includes('--voice')) {
      voice?.open();
      return;
    }
    showMainWindow();
    const link = argv.find((a) => a.startsWith('synqroy://'));
    if (link !== undefined) send('synqroy:event', { type: 'navigate', payload: link });
  });

  app.on('web-contents-created', (_e, contents) => {
    lockDownContents(contents);
  });

  void app.whenReady().then(async () => {
    hardenSession();
    serveRenderer(join(__dirname, '..', 'renderer'));
    installMacMenu();

    // The everyday window runs on the local or the remote account (or an empty one while the person
    // chooses); development windows keep their own profile.
    const userData = app.getPath('userData');
    const prepared =
      !options.isolated && profileName === 'default' ? prepareProfiles(userData) : undefined;
    if (prepared?.mode === 'none') startHidden = false;
    const dir = join(userData, 'profiles', prepared?.profile ?? profileName);
    if (options.cleanProfile) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    const newProfile = !existsSync(dir);
    data = new DataClient({
      entry: join(__dirname, '..', 'data', 'entry.cjs'),
      init: {
        dir,
        appVersion: app.getVersion(),
        platform: process.platform,
        systemZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        safeMode,
      },
      onChange: (batch: ChangeBatchDto) => {
        send('synqroy:change', batch);
        alerts?.onChange(batch);
        extensions?.onChange(batch);
        account?.poke();
        gcal?.onChange();
      },
      onFatal: (message) => {
        fatalMessage = message;
        send('synqroy:event', { type: 'fatal', payload: message });
      },
    });
    const client = data;
    const runtime = new ExtensionRuntime({
      call: (channel, params) => client.call(channel, params),
      profileDir: dir,
      outDir: join(__dirname, '..'),
      safeMode,
      startupPackage: options.install,
      developing: developmentPaths.length > 0,
      server: () => account?.api(),
      getWindow,
      openItem: (id) => {
        showMainWindow();
        send('synqroy:event', { type: 'open-item', payload: id });
      },
      emit: (event) => {
        send('synqroy:event', { type: 'ext-ui', payload: event });
      },
    });
    extensions = runtime;
    session.defaultSession.protocol.handle(EXT_SCHEME, (request) => runtime.serveView(request.url));
    const controller = new AccountController({
      call: (channel, params) => client.call(channel, params),
      session: sessionFile(join(dir, 'account.json'), {
        available: () => safeStorage.isAsyncEncryptionAvailable(),
        encrypt: (s) => safeStorage.encryptStringAsync(s),
        decrypt: async (b) => (await safeStorage.decryptStringAsync(b)).result,
      }),
      authorize: loopbackSignIn((url) => shell.openExternal(url)),
      device:
        prepared === undefined
          ? undefined
          : {
              mode: () => prepared.mode,
              localExists: () => localExists(userData),
              request: (op) => {
                requestOp(userData, op);
                // The new process must show its window: a copy started at login carries `--hidden`,
                // and relaunching with it would leave the next step waiting in the tray.
                app.relaunch({ args: args.filter((a) => a !== '--hidden') });
                app.exit(0);
              },
            },
      deviceName: hostname(),
      platform: process.platform,
      defaultServer: defaultServer(process.env, app.getAppPath()),
      onState: (state) => {
        send('synqroy:event', { type: 'account', payload: state });
        // Captures that waited for a sign-in or a connection.
        void captures?.drain().catch(() => undefined);
      },
    });
    account = controller;
    const google = new GcalController({
      data: (op, args) => client.call('xhost.gcal', { op, args }),
      server: () => controller.state().server,
      open: (url) => shell.openExternal(url),
      listen: gcalLoopback,
      token: tokenFile(join(dir, 'google.json'), {
        available: () => safeStorage.isAsyncEncryptionAvailable(),
        encrypt: (s) => safeStorage.encryptStringAsync(s),
        decrypt: async (b) => (await safeStorage.decryptStringAsync(b)).result,
      }),
      emit: (state) => {
        send('synqroy:event', { type: 'gcal', payload: state });
      },
    });
    gcal = google;
    const mail = new GmailController({
      data: (op, args) => client.call('xhost.gmail', { op, args }),
      server: () => controller.state().server,
      open: (url) => shell.openExternal(url),
      listen: gcalLoopback,
      token: tokenFile(join(dir, 'gmail.json'), {
        available: () => safeStorage.isAsyncEncryptionAvailable(),
        encrypt: (s) => safeStorage.encryptStringAsync(s),
        decrypt: async (b) => (await safeStorage.decryptStringAsync(b)).result,
      }),
      ai: () => controller.api(),
      emit: (state) => {
        send('synqroy:event', { type: 'gmail', payload: state });
      },
    });
    gmail = mail;
    const aiData = (op: string, args: Record<string, unknown>) =>
      client.call('xhost.ai', { op, args });
    const zone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;
    const helper = new AssistantController({
      data: aiData,
      api: () => controller.api(),
      account: () => controller.userId(),
      store: fileStore(join(dir, 'assistant.json')),
      zone,
      emit: (event) => {
        send('synqroy:event', { type: 'assistant', payload: event });
        voice?.send('synqroy:event', { type: 'assistant', payload: event });
      },
      notify: (title, body) => {
        if (!Notification.isSupported()) return;
        const note = new Notification({ title, body });
        note.on('click', () => {
          showMainWindow();
        });
        note.show();
      },
    });
    const reader = createCapture(dir, client, controller);
    captures = reader.controller;
    capture = reader.shell;
    // A development window has its own data; it should not send morning notifications about it.
    if (developmentPaths.length === 0) {
      setInterval(() => {
        // The next tick tries again; there is nothing for the user to do about a failure.
        helper.tick().catch(() => undefined);
      }, 10 * 60_000).unref();
    }
    const speaker = new VoiceShell(join(__dirname, '..', 'preload', 'index.cjs'));
    voice = speaker;
    registerRouter({
      capture: (channel, params) =>
        handleCaptureIpc(reader.shell, reader.controller, channel, params),
      gcal: (channel, params) => handleGcalIpc(google, channel, params),
      gmail: (channel, params) => handleGmailIpc(mail, channel, params),
      assistant: (channel, params) =>
        handleAssistantIpc(helper, aiData, zone, channel, params, speech()),
      account: (channel, params) =>
        handleAccountIpc(controller, channel, params, saveAs, () =>
          runtime.manager
            .list()
            .filter((e) => !e.dev)
            .map((e) => ({
              id: e.id,
              name: e.name,
              version: e.version,
              enabled: e.status === 'active',
              capabilities: e.approved,
            })),
        ),
      data,
      extensions: async (channel, params) => {
        const result = await handleExtensionsIpc(runtime, channel, params);
        if (channel === 'extensions.uninstall' && result.ok) {
          const { id } = params as { id: string };
          void controller
            .api()
            ?.removeInstallation(id)
            .catch(() => undefined);
        }
        return result;
      },
      getWindow,
      getVoiceWindow: () => speaker.window(),
      setTheme: (t) => {
        if (process.platform !== 'darwin') {
          mainWindow?.setTitleBarOverlay({
            color: t.background,
            symbolColor: t.foreground,
            height: 40,
          });
        }
        mainWindow?.setBackgroundColor(t.background);
      },
    });
    await data.start();
    // A development window never syncs: test data must not reach a real account.
    if (developmentPaths.length === 0) {
      await controller.start().catch((e: unknown) => {
        process.stderr.write(`Sync did not start: ${String(e)}\n`);
      });
      await google.start().catch((e: unknown) => {
        process.stderr.write(`Google Calendar sync did not start: ${String(e)}\n`);
      });
      await mail.start().catch((e: unknown) => {
        process.stderr.write(`Gmail did not start: ${String(e)}\n`);
      });
    }
    if (newProfile && options.seed !== undefined) {
      try {
        const fixture = JSON.parse(readFileSync(options.seed, 'utf8')) as unknown;
        const seeded = await client.call('xhost.admin', { op: 'seed', args: { fixture } });
        if (!seeded.ok) process.stderr.write(`[ext dev] test data: ${seeded.error.message}\n`);
      } catch (e) {
        process.stderr.write(`[ext dev] test data was not loaded: ${String(e)}\n`);
      }
    }
    await runtime.start().catch((e: unknown) => {
      // The calendar must work even if extensions cannot.
      process.stderr.write(`Extensions did not start: ${String(e)}\n`);
    });
    void runtime.loadDevelopment(developmentPaths);

    alerts = startAlerts({
      data,
      zone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
      openItem: (id) => {
        showMainWindow();
        send('synqroy:event', { type: 'open-item', payload: id });
      },
      openCentre: () => {
        showMainWindow();
        send('synqroy:event', { type: 'notification' });
      },
    });
    createTray();
    applyLoginItem();
    reader.shell.bindShortcut(reader.settings.shortcut);
    if (reader.shell.shortcutTaken && Notification.isSupported()) {
      new Notification({
        title: 'Capture shortcut is taken',
        body: 'Choose another in Settings → Capture.',
      }).show();
    }
    if (developmentPaths.length === 0 && !speaker.bindShortcut() && Notification.isSupported()) {
      new Notification({
        title: 'Voice shortcut is taken',
        body: 'Ctrl+Alt+A belongs to another program. Use “Ask by voice” in the tray menu.',
      }).show();
    }
    if (hasFlag('capture')) void reader.shell.start('screen');
    if (hasFlag('voice')) speaker.open();
    mainWindow = createWindow();
    if (fatalMessage !== undefined) send('synqroy:event', { type: 'fatal', payload: fatalMessage });
    void setupUpdater({
      data,
      notify: (message) => {
        send('synqroy:event', { type: 'update-ready', payload: message });
      },
    });
  });

  app.on('activate', showMainWindow);
  app.on('before-quit', () => {
    quitting = true;
    alerts?.stop();
    extensions?.stop();
    account?.stop();
    gcal?.stop();
    gmail?.stop();
    data?.stop();
    speechEngine?.stop();
  });
  // The app lives in the tray: closing every window must not quit it.
  app.on('window-all-closed', () => undefined);
}
