/** The assistant tab: a conversation, its message box, and the list of earlier ones (09 §8). */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Icon, IconButton, InlineMessage, MenuButton } from '@synqroy/ui-kit';
import type {
  AssistantEvent,
  AssistantState,
  Insight,
  ThreadEntry,
  ThreadView,
} from '../ipc/assistant.js';
import { attempt, notify, reportError } from './actions.js';
import { api, unwrap } from './api.js';
import { activity, Answer, Entry, Insights } from './assistantEntries.js';
import { useAssistant } from './assistantStore.js';
import { useVoice } from './assistantVoice.js';
import { COMMANDS } from './commands.js';
import { ThreadDrawer, useThreadActions } from './assistantThreads.js';
import { t, type AppMessageKey } from './i18n.js';
import { useItem } from './queries.js';
import { useUi } from './store.js';
import { openPage } from './layoutActions.js';
import './assistant.css';

const QUICK: readonly AppMessageKey[] = [
  'ai.quickToday',
  'ai.quickAttention',
  'ai.quickWeek',
  'ai.quickFree',
];

/** The entries, with each run of "looked at your calendar" lines folded into one. */
function Entries({
  threadId,
  entries,
  onRetry,
}: {
  readonly threadId: string;
  readonly entries: readonly ThreadEntry[];
  readonly onRetry: ((text: string) => void) | undefined;
}): ReactNode {
  const out: ReactNode[] = [];
  let looked = new Set<string>();
  const flush = (key: number): void => {
    if (looked.size === 0) return;
    out.push(
      <p key={`did-${String(key)}`} className="synqroy-chat-quiet">
        {[...looked].join(' · ')}
      </p>,
    );
    looked = new Set();
  };
  const asked = entries.findLast((e) => e.type === 'user');
  entries.forEach((entry, i) => {
    if (entry.type === 'activity') {
      looked.add(activity(entry.tool));
      return;
    }
    flush(i);
    const last = i === entries.length - 1;
    out.push(
      <Entry
        key={i}
        threadId={threadId}
        entry={entry}
        onRetry={
          last && entry.type === 'error' && asked && onRetry
            ? () => {
                onRetry(asked.text);
              }
            : undefined
        }
      />,
    );
  });
  flush(entries.length);
  return out;
}

export function useAssistantData(): {
  state: AssistantState | undefined;
  insights: readonly Insight[];
  reload: (dismiss?: { id: string; stamp: string }) => void;
} {
  const [state, setState] = useState<AssistantState>();
  const [insights, setInsights] = useState<readonly Insight[]>([]);
  const reload = useCallback((dismiss?: { id: string; stamp: string }) => {
    void attempt(async () => {
      setState(await unwrap(api.assistant.state({})));
      setInsights(await unwrap(api.assistant.insights(dismiss === undefined ? {} : { dismiss })));
    });
  }, []);
  useEffect(() => {
    reload();
    const offChange = api.onChange(() => {
      reload();
    });
    const offAccount = api.onEvent((e) => {
      if (e.type === 'account') reload();
    });
    return () => {
      offChange();
      offAccount();
    };
  }, [reload]);
  return { state, insights, reload };
}

export function AssistantPane(): ReactNode {
  const { state, insights, reload } = useAssistantData();
  const { threadId, draft, speak } = useAssistant();
  // Kept with the thread they belong to, so switching conversations never shows the wrong one.
  const [loaded, setLoaded] = useState<{ id: string; view: ThreadView }>();
  const [partial, setPartial] = useState({ id: '', text: '' });
  const view = loaded?.id === threadId ? loaded.view : undefined;
  const streaming = partial.id === threadId ? partial.text : '';
  const [sending, setSending] = useState(false);
  const [leftOut, setLeftOut] = useState<string>();
  const [listOpen, setListOpen] = useState(false);
  const [renaming, setRenaming] = useState<string>();
  const selected = useUi((s) => s.selection.itemId);
  const item = useItem(selected).data?.item;
  const context = item !== undefined && item.id !== leftOut ? item : undefined;
  const log = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  /** Whether the reader is at the end, so new words should keep it in view. */
  const following = useRef(true);
  const actions = useThreadActions(reload, (id) => {
    setRenaming(id);
    setListOpen(true);
  });

  const read = useCallback((id: string) => {
    unwrap(api.assistant.thread({ id })).then(
      (next) => {
        setLoaded({ id, view: next });
        setPartial({ id, text: '' });
      },
      () => {
        // The remembered conversation is gone: start from a new one, quietly.
        if (useAssistant.getState().threadId === id) useAssistant.setState({ threadId: null });
      },
    );
  }, []);

  useEffect(() => {
    following.current = true;
    if (threadId !== null) read(threadId);
    return api.onEvent((e) => {
      if (e.type !== 'assistant') return;
      const event = e.payload as AssistantEvent;
      if (event.delta === undefined) {
        read(event.threadId);
        reload();
      } else {
        const id = event.threadId;
        const delta = event.delta;
        setPartial((p) => ({ id, text: p.id === id ? p.text + delta : delta }));
      }
    });
  }, [threadId, read, reload]);

  // Changed or deleted on another device since it was read.
  const known = state?.threads.find((x) => x.id === threadId);
  const stamp = known?.updatedAt;
  useEffect(() => {
    const id = useAssistant.getState().threadId;
    if (id !== null) read(id);
  }, [stamp, read]);

  useEffect(() => {
    // Only the conversation scrolls; scrollIntoView would drag the whole window along.
    const box = log.current;
    if (!box) return;
    if (threadId === null) box.scrollTop = 0;
    else if (following.current) box.scrollTop = box.scrollHeight;
  }, [view, streaming, sending, threadId]);

  const busy = view?.busy === true || sending;
  const usable = state?.status === 'ready' && !state.needsNotice;
  const voice = useVoice((words) => {
    const before = useAssistant.getState().draft.trimEnd();
    useAssistant.setState({ draft: before === '' ? words : `${before} ${words}` });
    box.current?.focus();
  });
  const { toggle } = voice;
  const keys = (COMMANDS.find((c) => c.id === 'assistant.speak')?.shortcut ?? '').replace(
    'Mod',
    navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl',
  );

  const speakNow = useCallback(() => {
    if (state?.voice === false) {
      notify({ title: t('ai.voiceFailed'), description: t('ai.voiceMissing'), tone: 'danger' });
    } else toggle();
  }, [state?.voice, toggle]);

  // The shortcut may have opened this tab, so it waits until the state is known.
  useEffect(() => {
    if (!speak || state === undefined) return;
    useAssistant.setState({ speak: false });
    if (usable) speakNow();
  }, [speak, state, usable, speakNow]);

  // Messages from other devices arrive while the tab is open.
  useEffect(() => {
    const again = (): void => {
      reload();
    };
    const timer = setInterval(again, 30_000);
    window.addEventListener('focus', again);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', again);
    };
  }, [reload]);

  const send = (value: string): void => {
    const asked = value.trim();
    if (asked === '' || busy || !usable) return;
    setSending(true);
    following.current = true;
    useAssistant.setState({ draft: '' });
    void (async () => {
      try {
        const { threadId: id } = await unwrap(
          api.assistant.send({
            threadId,
            text: asked,
            ...(context === undefined
              ? {}
              : { context: { itemId: context.id, label: context.title.slice(0, 200) } }),
          }),
        );
        useAssistant.setState({ threadId: id });
        read(id);
        reload();
      } catch (e) {
        useAssistant.setState({ draft: asked });
        reportError(e, t('ai.sendFailed'));
      } finally {
        setSending(false);
      }
    })();
  };

  if (state === undefined) return <p className="synqroy-chat-quiet">{t('ai.loading')}</p>;

  return (
    <div className="synqroy-chat">
      <div className="synqroy-chat-head">
        <IconButton
          label={t('ai.conversations')}
          icon="menu"
          onPress={() => {
            setListOpen(true);
            reload();
          }}
        />
        <h2 className="synqroy-chat-title">{known?.title ?? t('ai.newThread')}</h2>
        {threadId !== null && (
          <IconButton
            label={t('ai.newThread')}
            icon="plus"
            onPress={() => {
              useAssistant.setState({ threadId: null });
            }}
          />
        )}
        {known !== undefined && (
          <MenuButton
            label={t('ai.options', { title: known.title })}
            entries={actions.entries(known)}
            onAction={(action) => {
              actions.run(action, known);
            }}
          />
        )}
      </div>

      <div
        ref={log}
        className="synqroy-chat-log"
        role="log"
        aria-label={t('ai.conversation')}
        aria-busy={busy}
        onScroll={(e) => {
          const box = e.currentTarget;
          following.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
        }}
      >
        {state.status !== 'ready' && (
          <InlineMessage tone="info">{t(`ai.${state.status}`)}</InlineMessage>
        )}
        {state.status === 'signedOut' && (
          <Button
            onPress={() => {
              openPage('settings');
            }}
          >
            {t('ai.openAccount')}
          </Button>
        )}
        {state.status === 'ready' && state.needsNotice && (
          <section className="synqroy-chat-card" aria-label={t('ai.noticeTitle')}>
            <strong>{t('ai.noticeTitle')}</strong>
            <p style={{ margin: 0 }}>
              {t('ai.noticeBody', { provider: state.provider ?? t('ai.theProvider') })}
            </p>
            <Button
              variant="primary"
              onPress={() => {
                void attempt(async () => {
                  await unwrap(api.assistant.settings({ patch: { acceptNotice: true } }));
                  reload();
                });
              }}
            >
              {t('ai.noticeAccept')}
            </Button>
          </section>
        )}

        {threadId === null ? (
          <>
            <div className="synqroy-chat-hello">
              <Icon name="sparkles" size="xl" />
              <strong>{t('ai.hello')}</strong>
              <p className="synqroy-chat-quiet">{t('ai.helloHelp')}</p>
              <div className="synqroy-chat-chips">
                {QUICK.map((key) => (
                  <Button
                    key={key}
                    variant="secondary"
                    isDisabled={!usable || busy}
                    onPress={() => {
                      send(t(key));
                    }}
                  >
                    {t(key)}
                  </Button>
                ))}
              </div>
            </div>
            {state.briefing !== null && (
              <section className="synqroy-chat-card" aria-label={t('ai.briefing')}>
                <strong>{t('ai.briefing')}</strong>
                <div className="synqroy-chat-answer">
                  <Answer text={state.briefing} />
                </div>
              </section>
            )}
            <Insights insights={insights} reload={reload} />
          </>
        ) : (
          <Entries
            threadId={threadId}
            entries={view?.entries ?? []}
            onRetry={usable && !busy ? send : undefined}
          />
        )}
        {streaming !== '' && (
          <div className="synqroy-chat-answer">
            <Answer text={streaming} />
          </div>
        )}
        {busy && streaming === '' && (
          <div role="status" aria-label={t('ai.thinking')}>
            <span className="synqroy-chat-dots" aria-hidden>
              <i />
              <i />
              <i />
            </span>
          </div>
        )}
      </div>

      <div className="synqroy-chat-foot">
        {context !== undefined && (
          <div className="synqroy-chat-tools">
            <span className="synqroy-chat-quiet">{t('ai.about', { title: context.title })}</span>
            <IconButton
              label={t('ai.dropContext')}
              icon="x"
              onPress={() => {
                setLeftOut(context.id);
              }}
            />
          </div>
        )}
        <div className="synqroy-chat-entry">
          <div className="synqroy-chat-box">
            <textarea
              ref={box}
              rows={1}
              aria-label={t('ai.message')}
              placeholder={t('ai.placeholder')}
              value={
                voice.phase === 'idle'
                  ? draft
                  : [draft.trimEnd(), voice.live].filter(Boolean).join(' ')
              }
              maxLength={4000}
              disabled={!usable}
              readOnly={voice.phase !== 'idle'}
              onChange={(e) => {
                useAssistant.setState({ draft: e.target.value });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send(draft);
                }
              }}
            />
            {busy ? (
              <IconButton
                label={t('ai.stop')}
                icon="stop"
                onPress={() => {
                  void attempt(() => unwrap(api.assistant.stop({})));
                }}
              />
            ) : (
              <IconButton
                label={t('ai.send')}
                icon="send"
                isDisabled={!usable || draft.trim() === ''}
                onPress={() => {
                  send(draft);
                }}
              />
            )}
          </div>
          <IconButton
            label={t(voice.phase === 'recording' ? 'ai.stopSpeaking' : 'ai.speak', { keys })}
            icon={voice.phase === 'recording' ? 'stop' : 'mic'}
            className={
              voice.phase === 'recording'
                ? 'synqroy-chat-mic synqroy-chat-recording'
                : 'synqroy-chat-mic'
            }
            isDisabled={!usable || voice.phase === 'writing'}
            onPress={speakNow}
          />
        </div>
        {voice.phase !== 'idle' && (
          <span role="status" className="synqroy-chat-quiet">
            {voice.phase === 'recording'
              ? t('ai.listening', { seconds: voice.seconds, keys })
              : t('ai.writing')}
          </span>
        )}
        {state.quota !== null && (
          <span className="synqroy-chat-quiet">
            {t('ai.left', { count: state.quota.remaining })}
          </span>
        )}
      </div>

      {listOpen && (
        <ThreadDrawer
          threads={state.threads}
          current={threadId}
          renaming={renaming}
          setRenaming={setRenaming}
          actions={actions}
          onSynced={reload}
          onClose={() => {
            setListOpen(false);
            setRenaming(undefined);
          }}
        />
      )}
      {actions.dialog}
    </div>
  );
}
