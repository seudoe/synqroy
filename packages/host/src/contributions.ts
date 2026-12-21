/**
 * The contribution registry (prompt 05 §9). What an extension shows outside its own views comes
 * from its manifest; at run time it may only update the values (status text, badge, title) and
 * ask the user a question. Nothing here adds a new contribution point.
 */
import { err, ok, type Capability } from '@synqroy/core';
import { wildcardMatches, type Manifest } from '@synqroy/protocol';
import type { ExtensionPromptDto, ExtensionUiDto, ExtensionUiEvent } from './uiTypes.js';
import { extError } from './errors.js';
import type { Handler } from './router.js';

export interface ContributionDeps {
  readonly ids: () => readonly string[];
  readonly manifestOf: (id: string) => Manifest | undefined;
  readonly isRunnable: (id: string) => boolean;
  readonly isDev: (id: string) => boolean;
  readonly mountOf: (id: string) => string | null;
  readonly toWorker: (id: string, viewId: string, message: unknown) => boolean;
  /** Tells the renderer to read the snapshot again, or to show or deliver something now. */
  readonly emit: (event: ExtensionUiEvent) => void;
  readonly runCommand: (id: string, command: string, args: unknown[]) => Promise<boolean>;
  /** Opens an address in the system browser. */
  readonly openExternal: (url: string) => void;
  /** Adds one optional capability after the user agreed. */
  readonly grant: (id: string, capability: Capability) => Promise<boolean>;
}

/** Status text may not pose as the system or as the app itself. */
const RESERVED = /^\s*(system|synqroy|sync)\b/i;
// Control characters, zero-width marks and bidirectional overrides could disguise a string.
const UNSAFE: readonly (readonly [number, number])[] = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2066, 0x2069],
];
export const clean = (s: string): string =>
  Array.from(s, (ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return UNSAFE.some(([from, to]) => c >= from && c <= to) ? ' ' : ch;
  })
    .join('')
    .trim();

interface Pending {
  readonly prompt: ExtensionPromptDto;
  readonly settle: (value: string | null) => void;
}

interface Live {
  readonly status: Map<
    string,
    { text?: string; tooltip?: string; icon?: string; hidden?: boolean }
  >;
  readonly badges: Map<string, number>;
  readonly titles: Map<string, string>;
  readonly commands: Set<string>;
  readonly progress: Map<string, string>;
}

const missing = (what: string) => err(extError('NOT_FOUND', `That ${what} is not declared.`));

/** Tasks one extension can show at once. */
const MAX_PROGRESS = 3;

export class ContributionRegistry {
  private readonly live = new Map<string, Live>();
  private readonly pending = new Map<string, Pending>();
  private next = 0;

  constructor(private readonly deps: ContributionDeps) {}

  private of(id: string): Live {
    let l = this.live.get(id);
    if (l === undefined) {
      l = {
        status: new Map(),
        badges: new Map(),
        titles: new Map(),
        commands: new Set(),
        progress: new Map(),
      };
      this.live.set(id, l);
    }
    return l;
  }

  private changed(): void {
    this.deps.emit({ type: 'changed' });
  }

  /** Drops run-time values and cancels open questions (disabled, crashed or removed). */
  forget(id: string): void {
    this.live.delete(id);
    for (const p of [...this.pending.values()]) {
      if (p.prompt.extensionId === id) p.settle(null);
    }
    this.changed();
  }

  snapshot(): ExtensionUiDto {
    const ui: ExtensionUiDto = {
      commands: [],
      menus: [],
      statusItems: [],
      views: [],
      keybindings: [],
      itemFields: [],
      progress: [],
      prompts: [...this.pending.values()].map((p) => p.prompt),
    };
    for (const id of this.deps.ids()) {
      const m = this.deps.manifestOf(id);
      if (m === undefined || !this.deps.isRunnable(id)) continue;
      const live = this.live.get(id);
      const name = clean(m.displayName);
      const c = m.contributes;
      const own = new Set(c.commands.map((x) => x.id));
      for (const [progressId, text] of live?.progress ?? []) {
        ui.progress.push({ extensionId: id, id: progressId, text: `${name}: ${text}` });
      }
      for (const cmd of c.commands) {
        ui.commands.push({ extensionId: id, id: cmd.id, title: `${name}: ${clean(cmd.title)}` });
      }
      // Menus may only point at the extension's own commands.
      for (const [location, entries] of Object.entries(c.menus)) {
        for (const e of entries) {
          const cmd = c.commands.find((x) => x.id === e.command);
          if (cmd !== undefined) {
            ui.menus.push({
              extensionId: id,
              location,
              command: cmd.id,
              title: clean(cmd.title),
              directoryId: location === 'extension/mount/context' ? this.deps.mountOf(id) : null,
            });
          }
        }
      }
      for (const s of c.statusBar) {
        const v = live?.status.get(s.id);
        const text = clean(v?.text ?? s.text ?? '');
        if (v?.hidden === true || text === '' || RESERVED.test(text)) continue;
        const tooltip = v?.tooltip ?? s.tooltip;
        ui.statusItems.push({
          extensionId: id,
          id: s.id,
          text,
          tooltip: tooltip === undefined ? name : `${name}: ${clean(tooltip)}`,
          command: s.command !== undefined && own.has(s.command) ? s.command : null,
        });
      }
      for (const view of c.views) {
        ui.views.push({
          extensionId: id,
          extensionName: name,
          version: m.version,
          dev: this.deps.isDev(id),
          id: view.id,
          title: clean(live?.titles.get(view.id) ?? view.title),
          location: view.location,
          entry: view.entry,
          icon: view.icon ?? null,
          badge: live?.badges.get(view.id) ?? null,
        });
      }
      for (const k of c.keybindings) {
        if (own.has(k.command)) {
          ui.keybindings.push({ extensionId: id, command: k.command, key: k.key });
        }
      }
      for (const f of c.itemFields) {
        ui.itemFields.push({
          extensionId: id,
          label: clean(f.label),
          pointer: f.pointer,
          type: f.type,
        });
      }
    }
    return ui;
  }

  /** The user's reply to a prompt; `null` means dismissed. */
  answer(promptId: string, value: string | null): boolean {
    const p = this.pending.get(promptId);
    if (p === undefined) return false;
    if (value !== null && p.prompt.kind === 'pick' && !p.prompt.items.some((i) => i.id === value)) {
      return false;
    }
    p.settle(value);
    return true;
  }

  private ask(
    extensionId: string,
    prompt: Omit<ExtensionPromptDto, 'promptId' | 'extensionId' | 'extensionName'>,
    signal: AbortSignal,
  ): Promise<string | null> | undefined {
    // One open question per extension, so it cannot bury the user in dialogs.
    if ([...this.pending.values()].some((p) => p.prompt.extensionId === extensionId)) {
      return undefined;
    }
    const promptId = `p${String(++this.next)}`;
    const name = clean(this.deps.manifestOf(extensionId)?.displayName ?? extensionId);
    return new Promise((resolve) => {
      const settle = (value: string | null): void => {
        if (!this.pending.delete(promptId)) return;
        signal.removeEventListener('abort', abort);
        this.changed();
        resolve(value);
      };
      const abort = (): void => {
        settle(null);
      };
      this.pending.set(promptId, {
        prompt: { ...prompt, promptId, extensionId, extensionName: name },
        settle,
      });
      signal.addEventListener('abort', abort);
      this.changed();
    });
  }

  /** Host-drawn sign-in consent; `undefined` when another question is already open. */
  async consent(id: string, text: string, signal: AbortSignal): Promise<boolean | undefined> {
    const answer = this.ask(id, this.note('consent', text), signal);
    return answer === undefined ? undefined : (await answer) === 'allow';
  }

  /** Shows a device code until `signal` aborts or the user closes it. */
  async showCode(id: string, text: string, signal: AbortSignal): Promise<void> {
    await this.ask(id, this.note('device', text), signal);
  }

  private note(kind: 'consent' | 'device', value: string) {
    return { kind, title: '', items: [], value: clean(value), password: false };
  }

  handlers(): Record<string, Handler> {
    const busy = () => err(extError('RATE_LIMITED', 'A question is already open.'));
    const view = (id: string, viewId: string) =>
      this.deps.manifestOf(id)?.contributes.views.some((v) => v.id === viewId) === true;
    const command = (id: string, cmd: string) =>
      this.deps.manifestOf(id)?.contributes.commands.some((c) => c.id === cmd) === true;
    const statusId = (id: string, item: string) =>
      this.deps.manifestOf(id)?.contributes.statusBar.some((s) => s.id === item) === true;

    return {
      'statusBar.update': (params, { conn }) => {
        const p = params as { id: string; text?: string; tooltip?: string; icon?: string };
        if (!statusId(conn.extensionId, p.id)) return missing('status item');
        if (p.text !== undefined && RESERVED.test(clean(p.text))) {
          return err(extError('VALIDATION_FAILED', 'Status text may not use a reserved word.'));
        }
        const { id, ...rest } = p;
        const status = this.of(conn.extensionId).status;
        status.set(id, { ...status.get(id), ...rest, hidden: false });
        this.changed();
        return ok(null);
      },
      'statusBar.hide': (params, { conn }) => {
        const { id } = params as { id: string };
        if (!statusId(conn.extensionId, id)) return missing('status item');
        this.of(conn.extensionId).status.set(id, { hidden: true });
        this.changed();
        return ok(null);
      },
      // Only declared commands exist; registering says the code is ready to handle one.
      'commands.register': (params, { conn }) => {
        const { id } = params as { id: string };
        if (!command(conn.extensionId, id)) return missing('command');
        this.of(conn.extensionId).commands.add(id);
        return ok(null);
      },
      // Own commands only: never another extension's, never a built-in (G3).
      'commands.execute': async (params, { conn }) => {
        const p = params as { id: string; args?: unknown[] };
        if (!command(conn.extensionId, p.id)) return missing('command');
        const ran = await this.deps.runCommand(conn.extensionId, p.id, p.args ?? []);
        return ran ? ok(null) : err(extError('INTERNAL', 'The command could not run.'));
      },
      'views.setBadge': (params, { conn }) => {
        const p = params as { viewId: string; count: number | null };
        if (!view(conn.extensionId, p.viewId)) return missing('view');
        const badges = this.of(conn.extensionId).badges;
        if (p.count === null || p.count === 0) badges.delete(p.viewId);
        else badges.set(p.viewId, p.count);
        this.changed();
        return ok(null);
      },
      'views.setTitle': (params, { conn }) => {
        const p = params as { viewId: string; title: string };
        if (!view(conn.extensionId, p.viewId)) return missing('view');
        this.of(conn.extensionId).titles.set(p.viewId, p.title);
        this.changed();
        return ok(null);
      },
      'views.reveal': (params, { conn }) => {
        const { viewId } = params as { viewId: string };
        if (!view(conn.extensionId, viewId)) return missing('view');
        this.deps.emit({ type: 'reveal', extensionId: conn.extensionId, viewId });
        return ok(null);
      },
      'views.postMessage': (params, { conn }) => {
        const p = params as { viewId: string; message: unknown };
        // From a view it goes to the extension's own worker; the sender is the connection (G3).
        if (conn.kind === 'view') {
          const sent = this.deps.toWorker(conn.extensionId, conn.viewId ?? '', p.message);
          return sent ? ok(null) : err(extError('INTERNAL', 'The extension is not running.'));
        }
        if (!view(conn.extensionId, p.viewId)) return missing('view');
        this.deps.emit({ type: 'post', extensionId: conn.extensionId, ...p });
        return ok(null);
      },
      'window.progress': (params, { conn }) => {
        const p = params as {
          progressId: string;
          title: string;
          message?: string;
          percent?: number;
          done?: boolean;
        };
        const { progress } = this.of(conn.extensionId);
        if (p.done === true) progress.delete(p.progressId);
        else if (progress.has(p.progressId) || progress.size < MAX_PROGRESS) {
          const message = p.message === undefined ? '' : ` — ${clean(p.message)}`;
          const percent = p.percent === undefined ? '' : ` (${String(Math.round(p.percent))}%)`;
          progress.set(p.progressId, `${clean(p.title)}${message}${percent}`);
        }
        this.changed();
        return ok(null);
      },
      'window.showMessage': (params, { conn }) => {
        const p = params as { level: 'info' | 'warning' | 'error'; message: string };
        const name = clean(this.deps.manifestOf(conn.extensionId)?.displayName ?? '');
        this.deps.emit({ type: 'message', level: p.level, text: `${name}: ${clean(p.message)}` });
        return ok(null);
      },
      'window.openExternal': (params, { conn }) => {
        const { url } = params as { url: string };
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          return err(extError('VALIDATION_FAILED', 'That is not an address.'));
        }
        // Only https, no sign-in part, and only on a site the manifest already declares.
        const declared = this.deps.manifestOf(conn.extensionId)?.network.origins ?? [];
        if (
          parsed.protocol !== 'https:' ||
          parsed.username !== '' ||
          parsed.password !== '' ||
          !declared.some((o) => wildcardMatches(o, parsed.origin))
        ) {
          return err(
            extError(
              'NETWORK_ORIGIN_DENIED',
              'That address is not on a site this extension declares.',
            ),
          );
        }
        this.deps.openExternal(parsed.href);
        return ok(null);
      },
      'window.showQuickPick': async (params, { conn, signal }) => {
        const p = params as {
          title?: string;
          items: { id: string; label: string; description?: string }[];
        };
        const answer = this.ask(
          conn.extensionId,
          {
            kind: 'pick',
            title: clean(p.title ?? ''),
            items: p.items.map((i) => ({
              id: i.id,
              label: clean(i.label),
              description: clean(i.description ?? ''),
            })),
            value: '',
            password: false,
          },
          signal,
        );
        return answer === undefined ? busy() : ok(await answer);
      },
      'window.showInputBox': async (params, { conn, signal }) => {
        const p = params as { prompt: string; value?: string; password?: boolean };
        const answer = this.ask(
          conn.extensionId,
          {
            kind: 'input',
            title: clean(p.prompt),
            items: [],
            value: p.value ?? '',
            password: p.password ?? false,
          },
          signal,
        );
        return answer === undefined ? busy() : ok(await answer);
      },
      'permissions.request': async (params, { conn, state, signal }) => {
        const p = params as { capability: Capability; reason?: string };
        if (state.approved.has(p.capability)) return ok({ granted: true });
        // Only what the manifest listed as optional can be asked for later.
        const optional = this.deps.manifestOf(conn.extensionId)?.capabilities.optional;
        if (optional?.includes(p.capability) !== true) {
          return err(extError('CAPABILITY_MISSING', 'That permission was not declared.'));
        }
        const answer = this.ask(
          conn.extensionId,
          {
            kind: 'permission',
            title: p.capability,
            items: [],
            value: clean(p.reason ?? ''),
            password: false,
          },
          signal,
        );
        if (answer === undefined) return busy();
        const yes = (await answer) === 'allow';
        return ok({ granted: yes && (await this.deps.grant(conn.extensionId, p.capability)) });
      },
    };
  }
}
