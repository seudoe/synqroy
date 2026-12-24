/** Every user action is a command (prompt 04 §9): menus, shortcuts and the palette share this list. */
import { stepDate, type PaletteCommand } from '@synqroy/ui-kit';
import { attempt, exportData, importData, redo, undo } from './actions.js';
import { api, unwrap } from './api.js';
import { openAssistant, useAssistant } from './assistantStore.js';
import { startEditingSelected } from './editing.js';
import { t } from './i18n.js';
import { useUi } from './store.js';
import { requestNewItem } from './newItem.js';
import { closePage, stepPage, togglePagePin, toggleSidebar, togglePanel } from './layoutActions.js';
import { todayIn } from './time.js';

export interface Command {
  readonly id: string;
  readonly label: string;
  readonly category: string;
  /** `Mod` is Ctrl on Windows/Linux and ⌘ on macOS. Single keys only fire outside text fields. */
  readonly shortcut?: string;
  readonly run: (ctx: CommandContext) => void;
}

export interface CommandContext {
  readonly zone: string;
}

const startCapture = (source: 'screen' | 'clipboard' | 'file'): void => {
  void attempt(async () => {
    await unwrap(api.capture.start({ source }));
  });
};

const ui = (): ReturnType<typeof useUi.getState> => useUi.getState();
const setView =
  (view: 'day' | 'week' | 'month' | 'year' | 'schedule' | 'nday'): (() => void) =>
  (): void => {
    ui().set({ view, page: 'calendar' });
  };

const ALL: readonly Command[] = [
  {
    id: 'tab.close',
    label: t('cmd.closeTab'),
    category: t('cmd.catTabs'),
    shortcut: 'Mod+W',
    run: (): void => {
      closePage(ui().page);
    },
  },
  {
    id: 'tab.pin',
    label: t('cmd.pinTab'),
    category: t('cmd.catTabs'),
    run: (): void => {
      togglePagePin(ui().page);
    },
  },
  {
    id: 'tab.next',
    label: t('cmd.nextTab'),
    category: t('cmd.catTabs'),
    shortcut: 'Mod+PageDown',
    run: (): void => {
      stepPage(1);
    },
  },
  {
    id: 'tab.previous',
    label: t('cmd.previousTab'),
    category: t('cmd.catTabs'),
    shortcut: 'Mod+PageUp',
    run: (): void => {
      stepPage(-1);
    },
  },
  {
    id: 'assistant.open',
    label: t('cmd.askAssistant'),
    category: t('cmd.catAssistant'),
    shortcut: 'Mod+Shift+A',
    run: (): void => {
      openAssistant();
    },
  },
  {
    id: 'assistant.speak',
    label: t('cmd.speak'),
    category: t('cmd.catAssistant'),
    shortcut: 'Mod+Shift+S',
    run: (): void => {
      openAssistant();
      useAssistant.setState({ speak: true });
    },
  },
  {
    id: 'assistant.plan',
    label: t('cmd.planWeek'),
    category: t('cmd.catAssistant'),
    run: (): void => {
      openAssistant(t('ai.quickWeek'));
    },
  },
  {
    id: 'capture.screen',
    label: t('cmd.captureScreen'),
    category: t('cmd.catCapture'),
    run: (): void => {
      startCapture('screen');
    },
  },
  {
    id: 'capture.clipboard',
    label: t('cmd.captureClipboard'),
    category: t('cmd.catCapture'),
    run: (): void => {
      startCapture('clipboard');
    },
  },
  {
    id: 'capture.file',
    label: t('cmd.captureFile'),
    category: t('cmd.catCapture'),
    run: (): void => {
      startCapture('file');
    },
  },
  {
    id: 'capture.text',
    label: t('cmd.captureText'),
    category: t('cmd.catCapture'),
    run: (): void => {
      ui().set({ captureTextOpen: true });
    },
  },
  {
    id: 'app.reload',
    label: t('cmd.reload'),
    category: t('cmd.catData'),
    shortcut: 'Mod+Shift+R',
    // Draws everything again from what is stored; a change made elsewhere shows up.
    run: (): void => {
      window.location.reload();
    },
  },
  {
    id: 'data.exportJson',
    label: t('cmd.exportJson'),
    category: t('cmd.catData'),
    run: (): void => void exportData('json'),
  },
  {
    id: 'data.exportIcs',
    label: t('cmd.exportIcs'),
    category: t('cmd.catData'),
    run: (): void => void exportData('ics'),
  },
  {
    id: 'data.import',
    label: t('cmd.importFile'),
    category: t('cmd.catData'),
    run: (): void => void importData(),
  },
  {
    id: 'item.new',
    label: t('cmd.newItem'),
    category: t('cmd.catItem'),
    shortcut: 'Mod+N',
    run: (): void => {
      requestNewItem();
    },
  },
  {
    id: 'item.quickAdd',
    label: t('cmd.quickAdd'),
    category: t('cmd.catItem'),
    shortcut: 'Mod+Shift+N',
    run: (): void => {
      ui().set({ quickAddOpen: true });
    },
  },
  {
    id: 'item.edit',
    label: t('cmd.edit'),
    category: t('cmd.catItem'),
    shortcut: 'E',
    run: startEditingSelected,
  },
  {
    id: 'edit.undo',
    label: t('cmd.undo'),
    category: t('cmd.catEdit'),
    shortcut: 'Mod+Z',
    run: (): void => void undo(),
  },
  {
    id: 'edit.redo',
    label: t('cmd.redo'),
    category: t('cmd.catEdit'),
    shortcut: 'Mod+Shift+Z',
    run: (): void => void redo(),
  },
  {
    id: 'nav.today',
    label: t('cmd.today'),
    category: t('cmd.catNav'),
    shortcut: 'T',
    run: (c: CommandContext): void => {
      ui().set({ date: todayIn(c.zone as never) });
    },
  },
  {
    id: 'nav.prev',
    label: t('cmd.prev'),
    category: t('cmd.catNav'),
    shortcut: 'Alt+ArrowLeft',
    run: (c: CommandContext): void => {
      const s = ui();
      s.set({ date: stepDate(s.view, s.date ?? todayIn(c.zone as never), -1, s.nDays) });
    },
  },
  {
    id: 'nav.next',
    label: t('cmd.next'),
    category: t('cmd.catNav'),
    shortcut: 'Alt+ArrowRight',
    run: (c: CommandContext): void => {
      const s = ui();
      s.set({ date: stepDate(s.view, s.date ?? todayIn(c.zone as never), 1, s.nDays) });
    },
  },
  {
    id: 'view.day',
    label: t('cmd.viewDay'),
    category: t('cmd.catView'),
    shortcut: 'Mod+1',
    run: setView('day'),
  },
  {
    id: 'view.week',
    label: t('cmd.viewWeek'),
    category: t('cmd.catView'),
    shortcut: 'Mod+2',
    run: setView('week'),
  },
  {
    id: 'view.month',
    label: t('cmd.viewMonth'),
    category: t('cmd.catView'),
    shortcut: 'Mod+3',
    run: setView('month'),
  },
  {
    id: 'view.year',
    label: t('cmd.viewYear'),
    category: t('cmd.catView'),
    shortcut: 'Mod+4',
    run: setView('year'),
  },
  {
    id: 'view.schedule',
    label: t('cmd.viewSchedule'),
    category: t('cmd.catView'),
    shortcut: 'Mod+5',
    run: setView('schedule'),
  },
  {
    id: 'view.sidebar',
    label: t('cmd.toggleSidebar'),
    category: t('cmd.catView'),
    shortcut: 'Mod+B',
    run: (): void => {
      toggleSidebar();
    },
  },
  {
    id: 'view.panel',
    label: t('cmd.togglePanel'),
    category: t('cmd.catView'),
    shortcut: 'Mod+J',
    run: (): void => {
      togglePanel();
    },
  },
  {
    id: 'view.focus',
    label: t('cmd.focusMode'),
    category: t('cmd.catView'),
    shortcut: 'Mod+Shift+F',
    run: (): void => {
      ui().set({ focusMode: !ui().focusMode });
    },
  },
];

/** A browser cannot capture the screen, so those commands exist only in the desktop app. */
export const COMMANDS: readonly Command[] = ALL.filter(
  (c) => api.platform !== 'web' || !c.id.startsWith('capture.'),
);

/** User overrides (command id → shortcut), applied over the defaults. */
let overrides: Readonly<Record<string, string>> = {};

export function shortcutOverrides(
  settings: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const raw = settings.keybindings;
  const out: Record<string, string> = {};
  if (typeof raw === 'object' && raw !== null)
    for (const [id, v] of Object.entries(raw)) if (typeof v === 'string' && v !== '') out[id] = v;
  return out;
}

export function setShortcutOverrides(next: Readonly<Record<string, string>>): void {
  overrides = next;
}

const shortcutOf = (c: Command): string | undefined => overrides[c.id] ?? c.shortcut;

/** Other commands that use the same shortcut. */
export function conflicts(
  id: string,
  shortcut: string,
  withOverrides: Readonly<Record<string, string>>,
): string[] {
  const want = shortcut.toLowerCase();
  return COMMANDS.filter(
    (c) => c.id !== id && (withOverrides[c.id] ?? c.shortcut ?? '').toLowerCase() === want,
  ).map((c) => c.label);
}

export const paletteCommands = (): PaletteCommand[] =>
  COMMANDS.map((c) => {
    const shortcut = shortcutOf(c);
    return {
      id: c.id,
      label: c.label,
      category: c.category,
      ...(shortcut === undefined ? {} : { shortcut }),
    };
  });

const isTextTarget = (el: EventTarget | null): boolean => {
  if (!(el instanceof HTMLElement)) return false;
  return (
    el.isContentEditable ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) ||
    ['textbox', 'combobox', 'searchbox', 'spinbutton'].includes(el.getAttribute('role') ?? '')
  );
};

/** Does this keyboard event press the shortcut (e.g. `Mod+Shift+N`)? */
export function matches(e: KeyboardEvent, shortcut: string, mac: boolean): boolean {
  const parts = shortcut.split('+');
  const key = parts[parts.length - 1] ?? '';
  const want = new Set(parts.slice(0, -1));
  const mod = mac ? e.metaKey : e.ctrlKey;
  if (want.has('Mod') !== mod) return false;
  if (want.has('Shift') !== e.shiftKey) return false;
  if (want.has('Alt') !== e.altKey) return false;
  if (!mac && e.metaKey) return false;
  return e.key.length === 1 ? e.key.toLowerCase() === key.toLowerCase() : e.key === key;
}

/** Finds the command for a key press; bare keys are ignored while typing. */
export function commandFor(e: KeyboardEvent, mac: boolean): Command | undefined {
  const typing = isTextTarget(e.target);
  return COMMANDS.find((c) => {
    const shortcut = shortcutOf(c);
    if (shortcut === undefined) return false;
    const bare = !shortcut.includes('+') || shortcut.startsWith('Alt+');
    if (typing && bare) return false;
    if (typing && (c.id === 'edit.undo' || c.id === 'edit.redo')) return false; // text undo wins
    return matches(e, shortcut, mac);
  });
}

/** For extension keybindings: only chords with the platform modifier are accepted. */
export const pressed = (e: KeyboardEvent, shortcut: string, mac: boolean): boolean =>
  shortcut.startsWith('Mod+') && matches(e, shortcut, mac);
