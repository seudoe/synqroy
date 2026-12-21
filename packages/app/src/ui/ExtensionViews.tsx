/**
 * Extension views (prompt 05 §10): a sandboxed iframe with an opaque origin, inside host chrome
 * that always says who provided it. The app creates the message channel, so the identity attached
 * to a request is the identity of the iframe it made, never anything the message claims (G3).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ExtensionViewFrame, InlineMessage } from '@synqroy/ui-kit';
import publicTokens from '@synqroy/ui-kit/public-tokens.json';
import type { ExtensionUiDto, ExtensionUiEvent } from '../ipc/index.js';
import { api } from './api.js';
import { t } from './i18n.js';
import { ExtensionMenu } from './extensionUi.js';

export type ViewInfo = ExtensionUiDto['views'][number];
export const viewKey = (v: { extensionId: string; id: string }): string =>
  `view:${v.extensionId}:${v.id}`;

/**
 * The public view tokens (03 §9) for the theme and density the app is showing now: colours follow
 * the theme, sizes and spacing follow the density, and the rest are fixed.
 */
function tokens(): Record<string, string> {
  const { theme: forced, density: chosen } = document.documentElement.dataset;
  const dark =
    forced === undefined
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : forced === 'dark';
  const density = chosen === 'comfortable' ? 'comfortable' : 'compact';
  const out: Record<string, string> = {};
  for (const x of publicTokens.tokens as {
    name: string;
    value?: string;
    values?: Record<string, string>;
  }[]) {
    const value = x.value ?? x.values?.[dark ? 'dark' : 'light'] ?? x.values?.[density];
    if (value !== undefined) out[x.name] = value;
  }
  return out;
}

const event = (name: string, payload: unknown) => ({ v: 1, event: name, payload });

/** What each view saved with `setState`, kept while the app runs. */
const saved = new Map<string, unknown>();
const MAX_STATE = 64 * 1024;

const environment = () => ({
  locale: navigator.language,
  zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  platform: navigator.platform,
  reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
});

function Frame({ view }: { readonly view: ViewInfo }): ReactNode {
  const frame = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const loads = useRef(0);
  const [generation, setGeneration] = useState(0);
  const [stopped, setStopped] = useState(false);
  const { extensionId: id, id: viewId } = view;
  const local = api.viewDocument;
  // Kept with the generation it was made for, so a reload never shows the one before.
  const [made, setMade] = useState<{ generation: number; html: string } | null>(null);
  const page = made?.generation === generation ? made.html : null;
  const unlisten = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (local === undefined) return;
    let current = true;
    void local(id, viewId).then((html) => {
      if (!current) return;
      if (html === null) setStopped(true);
      else setMade({ generation, html });
    });
    return () => {
      current = false;
    };
  }, [local, id, viewId, generation]);

  useEffect(() => {
    void api.extensions.openView({ id, viewId });
    const theme = new MutationObserver(() => {
      port.current?.postMessage(event('theme.changed', { tokens: tokens() }));
    });
    theme.observe(document.documentElement, { attributeFilter: ['data-theme', 'data-density'] });
    const off = api.onEvent((e) => {
      if (e.type !== 'ext-ui') return;
      const m = e.payload as ExtensionUiEvent;
      if (m.type === 'post' && m.extensionId === id && m.viewId === viewId) {
        port.current?.postMessage(event('view.message', { viewId, message: m.message }));
      }
    });
    return () => {
      off();
      unlisten.current();
      theme.disconnect();
      port.current?.close();
      port.current = null;
      void api.extensions.closeView({ id, viewId });
    };
  }, [id, viewId]);

  const handshake = (target: Window): void => {
    const channel = new MessageChannel();
    port.current = channel.port1;
    channel.port1.onmessage = (m: MessageEvent<unknown>) => {
      const data = m.data as { type?: unknown; key?: unknown; state?: unknown } | null;
      if (data?.type === 'synqroy-view-key') {
        const k = data as unknown as KeyboardEventInit;
        if (k.key === 'F6' || k.key === 'Escape') frame.current?.blur();
        window.dispatchEvent(new KeyboardEvent('keydown', k));
        return;
      }
      if (data?.type === 'synqroy-view-state') {
        const { state } = data as { state?: unknown };
        if (JSON.stringify([state]).length <= MAX_STATE) saved.set(`${id}/${viewId}`, state);
        return;
      }
      void api.extensions.viewRequest({ id, viewId, message: m.data }).then((r) => {
        if (r.ok && r.value.reply !== null) port.current?.postMessage(r.value.reply);
      });
    };
    // The frame has an opaque origin, so '*' is the only target it can be addressed by.
    target.postMessage({ type: 'synqroy-view-port', tokens: tokens() }, '*', [channel.port2]);
    const state = saved.get(`${id}/${viewId}`) ?? null;
    const init = { viewId, state, tokens: tokens(), environment: environment() };
    channel.port1.postMessage(event('view.init', init));
  };

  const connect = (): void => {
    loads.current += 1;
    const target = frame.current?.contentWindow;
    // A relay page loads a second time when the view is written into it. Any load beyond what was
    // expected means the page navigated away from what we loaded: drop it.
    const expected = page === null ? 1 : 2;
    if (loads.current > expected || target === null || target === undefined) {
      unlisten.current();
      port.current?.close();
      port.current = null;
      setStopped(true);
      return;
    }
    if (page === null) {
      handshake(target);
      return;
    }
    if (loads.current > 1) return;
    // Our relay page is up: hand it the view, and connect once the view's own scripts have run.
    const ready = (e: MessageEvent<unknown>): void => {
      const type = (e.data as { type?: unknown } | null)?.type;
      if (e.source !== target || type !== 'synqroy-view-ready') return;
      unlisten.current();
      handshake(target);
    };
    unlisten.current();
    window.addEventListener('message', ready);
    unlisten.current = () => {
      window.removeEventListener('message', ready);
    };
    target.postMessage({ type: 'synqroy-view-document', html: page }, '*');
  };

  return (
    <ExtensionViewFrame
      identity={{
        id,
        displayName: view.extensionName,
        version: view.version,
        source: view.dev ? 'development' : 'file',
      }}
      onAction={(action) => {
        if (action !== 'reload') return;
        loads.current = 0;
        setStopped(false);
        setGeneration((g) => g + 1);
      }}
    >
      <ExtensionMenu location="view/title" extensionId={id} arg={viewId} />
      {stopped ? (
        <InlineMessage tone="warning">{t('ext.viewStopped')}</InlineMessage>
      ) : local !== undefined && page === null ? null : (
        <iframe
          key={generation}
          ref={frame}
          title={view.title}
          sandbox="allow-scripts"
          allow=""
          referrerPolicy="no-referrer"
          src={local === undefined ? `synqroy-ext://${id}/${view.entry}` : '/ext-view.html'}
          onLoad={connect}
          style={{ display: 'block', inlineSize: '100%', blockSize: '100%', border: 0 }}
        />
      )}
    </ExtensionViewFrame>
  );
}

/** One extension view in a sidebar, the panel or the main view; it unloads when it is closed. */
export function ExtensionViewHost({ view }: { readonly view: ViewInfo }): ReactNode {
  return (
    <div style={{ blockSize: '100%', flex: 1, minBlockSize: 0 }}>
      <Frame view={view} />
    </div>
  );
}
