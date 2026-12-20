/**
 * The voice assistant's window: small, bottom-right, above everything. It records as soon as it
 * opens; what it shows is `ui/VoiceWindow.tsx`, and closing it throws the recording away.
 */
import { BrowserWindow, globalShortcut, screen } from 'electron';
import { APP_URL, WEB_PREFERENCES } from './security.js';

export const VOICE_SHORTCUT = 'CommandOrControl+Alt+A';
const WIDTH = 420;
const HEIGHT = 480;

export class VoiceShell {
  private win: BrowserWindow | undefined;

  constructor(private readonly preload: string) {}

  window(): BrowserWindow | undefined {
    return this.win === undefined || this.win.isDestroyed() ? undefined : this.win;
  }

  /** False when something else already has the shortcut. */
  bindShortcut(): boolean {
    return globalShortcut.register(VOICE_SHORTCUT, () => {
      this.open();
    });
  }

  /** Opens the window; when it is already open, starts or stops the recording. */
  open(): void {
    const existing = this.window();
    if (existing !== undefined) {
      existing.show();
      existing.focus();
      this.send('synqroy:event', { type: 'voice-toggle' });
      return;
    }
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const win = new BrowserWindow({
      x: workArea.x + workArea.width - WIDTH - 16,
      y: workArea.y + workArea.height - HEIGHT - 16,
      width: WIDTH,
      height: HEIGHT,
      show: false,
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      title: 'Synqroy voice',
      webPreferences: { ...WEB_PREFERENCES, preload: this.preload },
    });
    win.setAlwaysOnTop(true, 'floating');
    win.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    win.once('ready-to-show', () => {
      win.show();
      win.focus();
    });
    win.on('closed', () => {
      if (this.win === win) this.win = undefined;
    });
    this.win = win;
    void win.loadURL(`${APP_URL}?window=voice`);
  }

  send(channel: string, payload: unknown): void {
    this.window()?.webContents.send(channel, payload);
  }
}
