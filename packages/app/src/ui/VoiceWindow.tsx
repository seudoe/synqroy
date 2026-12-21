/**
 * The small window behind Ctrl+Alt+A: speak, watch the words, press Enter to send them. What
 * the assistant wants to change is asked for here, with the same cards as in the app.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, InlineMessage, ToastRegion } from '@synqroy/ui-kit';
import type { AssistantEvent, AssistantState, ThreadView } from '../ipc/assistant.js';
import { attempt, reportError, toasts } from './actions.js';
import { api, unwrap } from './api.js';
import { Answer, Entry } from './assistantEntries.js';
import { useVoice } from './assistantVoice.js';
import { t } from './i18n.js';
import './assistant.css';

/** The sound level, drawn as one bar that grows with the voice. */
function Meter({ level }: { readonly level: () => number }): ReactNode {
  const [now, setNow] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => {
      // Speech sits low on a linear scale; the root makes it visible.
      setNow(Math.min(1, Math.sqrt(level()) * 1.8));
    }, 80);
    return () => {
      clearInterval(timer);
    };
  }, [level]);
  return (
    <div
      role="meter"
      aria-label={t('voice.level')}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(now * 100)}
      style={{ blockSize: 8, borderRadius: 4, background: 'var(--divider-subtle)' }}
    >
      <div
        style={{
          blockSize: '100%',
          inlineSize: `${String(Math.max(2, now * 100))}%`,
          borderRadius: 4,
          background: 'var(--accent)',
        }}
      />
    </div>
  );
}

export function VoiceWindow(): ReactNode {
  const [state, setState] = useState<AssistantState>();
  const [draft, setDraft] = useState('');
  const [threadId, setThreadId] = useState<string | null>(null);
  const [view, setView] = useState<ThreadView>();
  const [partial, setPartial] = useState('');
  const [sending, setSending] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);

  const usable = state?.status === 'ready' && !state.needsNotice && state.voice;
  const busy = sending || view?.busy === true;

  const read = useCallback((id: string) => {
    void attempt(async () => {
      setView(await unwrap(api.assistant.thread({ id })));
      setPartial('');
    });
  }, []);

  const send = (said = draft): void => {
    const text = said.trim();
    if (text === '' || busy || !usable) return;
    setSending(true);
    setDraft('');
    void (async () => {
      try {
        const made = await unwrap(api.assistant.send({ threadId, text }));
        setThreadId(made.threadId);
        read(made.threadId);
      } catch (e) {
        setDraft(text);
        reportError(e, t('ai.sendFailed'));
      } finally {
        setSending(false);
      }
    })();
  };

  /** Enter was pressed while speaking: send as soon as the words are in. */
  const sendAfter = useRef(false);
  const voice = useVoice((words) => {
    const text = [draft.trim(), words].filter(Boolean).join(' ');
    setDraft(text);
    box.current?.focus();
    if (sendAfter.current) send(text);
  });
  const { toggle, cancel, phase } = voice;

  const look = useCallback(
    () =>
      attempt(() => unwrap(api.assistant.state({}))).then((next) => {
        if (next !== undefined) setState(next);
        return next;
      }),
    [],
  );

  // Recording starts at once; if it turns out it cannot be used, it stops and says why.
  useEffect(() => {
    toggle();
    void look().then((s) => {
      if (s !== undefined && (s.status !== 'ready' || s.needsNotice || !s.voice)) cancel();
    });
  }, [toggle, cancel, look]);

  useEffect(() => {
    if (threadId !== null) read(threadId);
    return api.onEvent((e) => {
      if (e.type === 'voice-toggle') {
        if (phase === 'recording' || (usable && !busy)) toggle();
        return;
      }
      if (e.type !== 'assistant') return;
      const event = e.payload as AssistantEvent;
      if (event.threadId !== threadId) return;
      const { delta } = event;
      if (delta === undefined) read(event.threadId);
      else setPartial((p) => p + delta);
    });
  }, [threadId, read, phase, usable, busy, toggle]);

  useEffect(() => {
    if (phase === 'idle') sendAfter.current = false;
  }, [phase]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') window.close();
      else if (e.key === 'Enter' && phase === 'recording') {
        // Not also the box's Enter, which would send what was there before.
        e.preventDefault();
        e.stopPropagation();
        sendAfter.current = true;
        toggle();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
    };
  }, [phase, toggle]);

  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (log.current !== null) log.current.scrollTop = log.current.scrollHeight;
  }, [view, partial]);

  return (
    <div className="synqroy-chat" style={{ blockSize: '100vh' }}>
      <div className="synqroy-chat-head">
        <h2 className="synqroy-chat-title">{t('voice.title')}</h2>
        <Button
          variant="secondary"
          onPress={() => {
            window.close();
          }}
        >
          {t('voice.close')}
        </Button>
      </div>

      <div ref={log} className="synqroy-chat-log" role="log" aria-busy={busy}>
        {state !== undefined && state.status !== 'ready' && (
          <InlineMessage tone="info">
            {t(state.status === 'signedOut' ? 'voice.signedOut' : `ai.${state.status}`)}
          </InlineMessage>
        )}
        {state?.status === 'ready' && !state.voice && (
          <InlineMessage tone="info">{t('ai.voiceMissing')}</InlineMessage>
        )}
        {state?.status === 'ready' && state.needsNotice && (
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
                  const next = await look();
                  if (next?.voice === true) toggle();
                });
              }}
            >
              {t('ai.noticeAccept')}
            </Button>
          </section>
        )}

        {view?.entries.map((entry, i) => {
          if (entry.type === 'activity' || threadId === null) return null;
          // Items named in an answer open in the app, not in this window.
          const shown = entry.type === 'assistant' ? { ...entry, refs: [] } : entry;
          return <Entry key={i} threadId={threadId} entry={shown} />;
        })}
        {partial !== '' && (
          <div className="synqroy-chat-answer">
            <Answer text={partial} />
          </div>
        )}
        {busy && partial === '' && (
          <p role="status" className="synqroy-chat-quiet">
            {t('ai.thinking')}
          </p>
        )}
      </div>

      <div className="synqroy-chat-foot">
        {phase === 'recording' && <Meter level={voice.level} />}
        {phase !== 'idle' && (
          <span role="status" className="synqroy-chat-quiet">
            {phase === 'recording'
              ? t('voice.listening', { seconds: voice.seconds })
              : t('ai.writing')}
          </span>
        )}
        {phase === 'recording' && voice.liveOff && (
          <InlineMessage tone="info">{t('voice.liveOff')}</InlineMessage>
        )}
        <textarea
          ref={box}
          rows={3}
          aria-label={t('ai.message')}
          placeholder={t('voice.placeholder')}
          value={phase === 'idle' ? draft : [draft.trimEnd(), voice.live].filter(Boolean).join(' ')}
          maxLength={4000}
          disabled={!usable}
          readOnly={phase !== 'idle'}
          style={{ font: 'inherit', padding: 8, borderRadius: 8, resize: 'none' }}
          onChange={(e) => {
            setDraft(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="synqroy-chat-tools">
          {phase === 'idle' && (
            <>
              <Button variant="secondary" isDisabled={!usable} onPress={toggle}>
                {t('voice.again')}
              </Button>
              <Button
                variant="primary"
                isDisabled={!usable || busy || draft.trim() === ''}
                onPress={() => {
                  send();
                }}
              >
                {t('ai.send')}
              </Button>
            </>
          )}
        </div>
      </div>
      <ToastRegion queue={toasts} />
    </div>
  );
}
