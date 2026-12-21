/**
 * The Electron side of capture (prompt 10 §3–§5): the shortcut, the screen frames, the selection
 * overlay and the review card. What happens to a capture is in `capture/controller.ts`.
 */
import { statSync, readFileSync } from 'node:fs';
import type { SpeechLink } from '@synqroy/app/ipc/speech';
import {
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  screen,
  systemPreferences,
  type Display,
  type IpcMainInvokeEvent,
  type NativeImage,
} from 'electron';
import type { CaptureController, CommandOutcome } from '../capture/controller.js';
import { prepareImage } from '../capture/image.js';
import { CardCommandSchema, OverlayResultSchema } from '../capture/messages.js';
import type {
  CaptureSource,
  CaptureWindowInit,
  CardView,
  OverlayInit,
  OverlayResult,
} from '@synqroy/app/capture';
import type { IpcResult } from '@synqroy/app/ipc/define';
import { APP_URL, WEB_PREFERENCES, isAppUrl } from './security.js';

const CARD_WIDTH = 420;
const CARD_MAX_HEIGHT = 560;
const FOCUS_CARD = 'CommandOrControl+Alt+R';
const MAX_FILE = 20 * 1024 * 1024;

export interface ShellDeps {
  readonly controller: CaptureController;
  readonly preload: string;
  /** Who reads captures, for the privacy line; `null` when not known. */
  readonly provider: () => string | null;
  /** Whether speech can be written down right now. */
  readonly voice: () => boolean;
  /** A preview of speech still going on. */
  readonly hear: (audio: string) => Promise<string>;
  /** Speech on this computer. */
  readonly speech: SpeechLink;
  readonly openSignIn: () => void;
  /** Only the everyday app takes the global shortcut. */
  readonly useShortcut: boolean;
  /** A development window may name a picture instead of choosing it by hand. */
  readonly testFile?: string | undefined;
  readonly report: (line: string) => void;
}

interface Overlay {
  readonly win: BrowserWindow;
  readonly init: OverlayInit;
  readonly done: (result: OverlayResult) => void;
}

export class CaptureShell {
  private readonly overlays = new Map<number, Overlay>();
  private card: BrowserWindow | undefined;
  private view: CardView = { sections: [], folders: [] };
  private selecting = false;
  private startedAt = 0;
  private registered: string | undefined;
  shortcutTaken = false;

  constructor(private readonly deps: ShellDeps) {}

  /** Registers the shortcut, or notes that something else has it. */
  bindShortcut(accelerator: string): void {
    if (!this.deps.useShortcut) return;
    if (this.registered !== undefined) globalShortcut.unregister(this.registered);
    this.registered = undefined;
    let ok = false;
    try {
      ok = globalShortcut.register(accelerator, () => {
        void this.start('screen');
      });
    } catch {
      /* not a key combination the system understands */
    }
    if (ok) this.registered = accelerator;
    this.shortcutTaken = !ok;
  }

  async start(source: CaptureSource, text?: string): Promise<void> {
    try {
      if (source === 'text') {
        if (text !== undefined && text.trim() !== '') {
          await this.deps.controller.submit({ source, text: text.slice(0, 40_000), at: now() });
        }
      } else if (source === 'screen') await this.fromScreen();
      else if (source === 'clipboard') await this.fromClipboard();
      else await this.fromFile();
    } catch {
      this.selecting = false;
      this.closeOverlays();
      this.deps.controller.fail(source, 'The capture did not work. Try again.');
    }
  }

  /** The card's content changed: show, update or remove the window. */
  show(view: CardView): void {
    this.view = view;
    if (view.sections.length === 0) {
      globalShortcut.unregister(FOCUS_CARD);
      this.card?.destroy();
      this.card = undefined;
      return;
    }
    if (this.card === undefined || this.card.isDestroyed()) this.card = this.createCard();
    else this.card.webContents.send('capture-ui:view', view);
  }

  register(): void {
    ipcMain.handle('capture-ui:init', (event): CaptureWindowInit | null => {
      const overlay = this.overlayFor(event);
      if (overlay !== undefined) return { role: 'overlay', overlay: overlay.init };
      return this.isCard(event) ? { role: 'card', view: this.view } : null;
    });
    ipcMain.handle('capture-ui:ready', (event) => {
      const overlay = this.overlayFor(event);
      if (overlay === undefined) return;
      const bounds = overlay.win.getBounds();
      overlay.win.show();
      // Windows may size a window wrongly the first time it lands on a differently scaled display.
      overlay.win.setBounds(bounds);
      overlay.win.focus();
      if (this.startedAt > 0) {
        this.deps.report(`capture overlay shown in ${String(Date.now() - this.startedAt)} ms`);
        this.startedAt = 0;
      }
    });
    ipcMain.handle('capture-ui:done', (event, raw: unknown) => {
      const parsed = OverlayResultSchema.safeParse(raw);
      const overlay = this.overlayFor(event);
      if (overlay === undefined || !parsed.success) return;
      const data = parsed.data;
      if (data.kind === 'cancel') {
        overlay.done(data);
        return;
      }
      const { kind, area, redactions, instruction, audio, spoken } = data;
      overlay.done({
        kind,
        area,
        redactions,
        ...(instruction === undefined ? {} : { instruction }),
        ...(audio === undefined ? {} : { audio }),
        ...(spoken === undefined ? {} : { spoken }),
      });
    });
    ipcMain.handle('capture-ui:hear', async (event, audio: unknown) => {
      if (this.overlayFor(event) === undefined) return '';
      if (typeof audio !== 'string' || audio.length === 0 || audio.length > 3_000_000) return '';
      return await this.deps.hear(audio);
    });
    ipcMain.handle('capture-ui:speech', async (event, raw: unknown) => {
      if (this.overlayFor(event) === undefined) return null;
      const m = raw as {
        op?: unknown;
        prepare?: unknown;
        id?: unknown;
        pcm?: unknown;
        keep?: unknown;
      };
      const id = typeof m.id === 'string' && m.id.length <= 100 ? m.id : '';
      const speech = this.deps.speech;
      if (m.op === 'status') return await speech.status(m.prepare === true);
      if (m.op === 'open') return await speech.open();
      if (id === '') return '';
      if (m.op === 'feed' && typeof m.pcm === 'string' && m.pcm.length <= 2_000_000) {
        return await speech.feed(id, m.pcm);
      }
      if (m.op === 'close') return await speech.close(id, m.keep === true);
      return '';
    });
    ipcMain.handle('capture-ui:command', async (event, raw: unknown) => {
      const parsed = CardCommandSchema.safeParse(raw);
      if (!this.isCard(event) || !parsed.success) return {};
      return this.follow(await this.deps.controller.command(parsed.data as never));
    });
    ipcMain.handle('capture-ui:resize', (event, height: unknown) => {
      if (!this.isCard(event) || typeof height !== 'number' || this.card === undefined) return;
      this.place(this.card, Math.min(CARD_MAX_HEIGHT, Math.max(120, Math.round(height))));
    });
  }

  private follow(outcome: CommandOutcome): { confirm?: number } {
    if (outcome.signIn === true) this.deps.openSignIn();
    if (outcome.recapture === true) void this.start('screen');
    return outcome.confirm === undefined ? {} : { confirm: outcome.confirm };
  }

  private async fromScreen(): Promise<void> {
    if (this.selecting) return;
    if (
      process.platform === 'darwin' &&
      systemPreferences.getMediaAccessStatus('screen') === 'denied'
    ) {
      this.deps.controller.fail(
        'screen',
        'Allow Synqroy to record the screen in System Settings → Privacy & Security.',
      );
      return;
    }
    this.selecting = true;
    this.startedAt = Date.now();
    // The frames are taken before any window of ours appears, one per display.
    const frames = await Promise.all(
      screen.getAllDisplays().map(async (display) => {
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: {
            width: Math.round(display.size.width * display.scaleFactor),
            height: Math.round(display.size.height * display.scaleFactor),
          },
        });
        const own =
          sources.find((s) => s.display_id === String(display.id)) ??
          (sources.length === 1 ? sources[0] : undefined);
        return own === undefined || own.thumbnail.isEmpty()
          ? undefined
          : { display, image: own.thumbnail };
      }),
    );
    const usable = frames.filter((f) => f !== undefined);
    if (usable.length === 0) {
      this.selecting = false;
      this.deps.controller.fail('screen', 'The screen could not be read. Try “Capture from file”.');
      return;
    }
    await this.select(
      'screen',
      usable.map((f) => ({ ...f, mode: 'screen' as const })),
    );
  }

  private async fromClipboard(): Promise<void> {
    const image = await clipboardImage();
    if (image !== undefined) {
      await this.preview('clipboard', image);
      return;
    }
    const text = (await clipboard.readText()).trim();
    if (text === '') {
      this.deps.controller.fail('clipboard', 'There is no picture or text on the clipboard.');
      return;
    }
    await this.deps.controller.submit({
      source: 'clipboard',
      text: text.slice(0, 40_000),
      at: now(),
    });
  }

  private async fromFile(): Promise<void> {
    let path = this.deps.testFile;
    if (path === undefined) {
      const chosen = await dialog.showOpenDialog({
        title: 'Capture from file',
        properties: ['openFile'],
        filters: [{ name: 'Pictures and text', extensions: ['png', 'jpg', 'jpeg', 'txt'] }],
      });
      path = chosen.filePaths[0];
    }
    if (path === undefined) return;
    if (statSync(path).size > MAX_FILE) {
      this.deps.controller.fail('file', 'That file is larger than 20 MB.');
      return;
    }
    if (path.toLowerCase().endsWith('.txt')) {
      const text = readFileSync(path, 'utf8').slice(0, 40_000);
      await this.deps.controller.submit({ source: 'file', text, at: now() });
      return;
    }
    const image = nativeImage.createFromPath(path);
    if (image.isEmpty()) {
      this.deps.controller.fail('file', 'That file is not a picture Synqroy can read.');
      return;
    }
    await this.preview('file', image);
  }

  private async preview(source: CaptureSource, image: NativeImage): Promise<void> {
    if (this.selecting) return;
    this.selecting = true;
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    await this.select(source, [{ display, image, mode: 'preview' }]);
  }

  /** Waits for one overlay to answer, closes them all, then reads what was chosen. */
  private async select(
    source: CaptureSource,
    frames: { display: Display; image: NativeImage; mode: OverlayInit['mode'] }[],
  ): Promise<void> {
    const chosen = await new Promise<{ result: OverlayResult; image?: NativeImage }>((resolve) => {
      for (const frame of frames) {
        const win = this.createOverlay(frame.display);
        const size = frame.image.getSize();
        const id = win.webContents.id;
        this.overlays.set(id, {
          win,
          init: {
            image: `data:image/jpeg;base64,${frame.image.toJPEG(92).toString('base64')}`,
            width: size.width,
            height: size.height,
            mode: frame.mode,
            provider: this.deps.provider(),
            voice: this.deps.voice(),
          },
          done: (result) => {
            resolve({ result, image: frame.image });
          },
        });
        win.on('closed', () => {
          resolve({ result: { kind: 'cancel' } });
        });
        void win.loadURL(`${APP_URL}?window=capture`);
      }
    });
    this.closeOverlays();
    this.selecting = false;
    const { result, image } = chosen;
    if (result.kind === 'cancel' || image === undefined) return;
    const made = prepareImage(image, result.area, result.redactions, (bitmap, size) =>
      nativeImage.createFromBitmap(bitmap, size),
    );
    if (!made.ok) {
      this.deps.controller.fail(
        source,
        made.reason === 'blank'
          ? 'This area looks empty or protected.'
          : made.reason === 'small'
            ? 'That area is too small to read.'
            : 'That picture is too large to send.',
        source === 'screen' ? ['recapture'] : [],
      );
      return;
    }
    const said = result.spoken?.trim() ?? '';
    const instruction = [result.instruction?.trim() ?? '', said]
      .filter((x) => x !== '')
      .join('. ')
      .slice(0, 500);
    await this.deps.controller.submit({
      source,
      image: made.dataUrl,
      at: now(),
      ...(instruction === '' ? {} : { instruction }),
      ...(said === '' ? {} : { said }),
      ...(result.audio === undefined ? {} : { audio: result.audio }),
    });
  }

  private createOverlay(display: Display): BrowserWindow {
    const win = new BrowserWindow({
      ...display.bounds,
      show: false,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      enableLargerThanScreen: true,
      backgroundColor: '#000000',
      webPreferences: { ...WEB_PREFERENCES, preload: this.deps.preload },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    return win;
  }

  private closeOverlays(): void {
    const all = [...this.overlays.values()];
    this.overlays.clear();
    for (const { win } of all) if (!win.isDestroyed()) win.destroy();
  }

  private createCard(): BrowserWindow {
    const win = new BrowserWindow({
      width: CARD_WIDTH,
      height: 200,
      show: false,
      frame: false,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      title: 'Synqroy capture',
      webPreferences: { ...WEB_PREFERENCES, preload: this.deps.preload },
    });
    win.setAlwaysOnTop(true, 'floating');
    this.place(win, 200);
    win.once('ready-to-show', () => {
      // It must not take the keyboard from whatever the user is doing.
      win.showInactive();
    });
    // Alt+F4 asks the same question as the close button.
    win.on('close', (event) => {
      event.preventDefault();
      void this.deps.controller.command({ kind: 'close' }).then((outcome) => {
        if (outcome.confirm !== undefined) {
          win.webContents.send('capture-ui:confirm', outcome.confirm);
        }
      });
    });
    globalShortcut.register(FOCUS_CARD, () => {
      this.card?.show();
      this.card?.focus();
    });
    void win.loadURL(`${APP_URL}?window=capture`);
    return win;
  }

  private place(win: BrowserWindow, height: number): void {
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const top = this.corner() === 'top-right';
    win.setBounds({
      x: workArea.x + workArea.width - CARD_WIDTH - 16,
      y: top ? workArea.y + 16 : workArea.y + workArea.height - height - 16,
      width: CARD_WIDTH,
      height,
    });
  }

  private corner(): string {
    return this.deps.controller.corner();
  }

  private overlayFor(event: IpcMainInvokeEvent): Overlay | undefined {
    return this.fromApp(event) ? this.overlays.get(event.sender.id) : undefined;
  }

  private isCard(event: IpcMainInvokeEvent): boolean {
    return this.fromApp(event) && event.sender.id === this.card?.webContents.id;
  }

  private fromApp(event: IpcMainInvokeEvent): boolean {
    const frame = event.senderFrame;
    return frame !== null && frame === event.sender.mainFrame && isAppUrl(frame.url);
  }
}

const now = (): string => new Date().toISOString();

async function clipboardImage(): Promise<NativeImage | undefined> {
  for (const item of await clipboard.read()) {
    const type = item.types.find((x) => x === 'image/png' || x === 'image/jpeg');
    if (type === undefined) continue;
    const blob = await item.getType<'image/png'>(type as 'image/png');
    const image = nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()));
    if (!image.isEmpty()) return image;
  }
  return undefined;
}

interface Params {
  readonly source: CaptureSource;
  readonly text?: string;
  readonly patch: Parameters<CaptureController['update']>[0];
  readonly action: 'clearHistory' | 'discard' | 'processQueue';
  readonly id?: string;
}

/** What the main window may ask for: start a capture, and its settings. */
export async function handleCaptureIpc(
  shell: CaptureShell,
  controller: CaptureController,
  channel: string,
  raw: unknown,
): Promise<IpcResult<unknown>> {
  const p = raw as Params;
  const state = async (): Promise<IpcResult<unknown>> => ({
    ok: true,
    value: await controller.state(shell.shortcutTaken),
  });
  switch (channel) {
    case 'capture.start':
      // The window that asked must not wait for the reading to finish.
      void shell.start(p.source, p.text);
      return { ok: true, value: {} };
    case 'capture.state':
      return await state();
    case 'capture.settings':
      controller.update(p.patch);
      if (p.patch.shortcut !== undefined) shell.bindShortcut(p.patch.shortcut);
      return await state();
    case 'capture.manage':
      if (p.action === 'clearHistory') controller.clearHistory();
      else if (p.action === 'discard' && p.id !== undefined) await controller.discardQueued(p.id);
      else if (p.action === 'processQueue') void controller.drain();
      return await state();
    default:
      return { ok: false, error: { code: 'IPC_FORBIDDEN', message: 'Unknown request.' } };
  }
}
