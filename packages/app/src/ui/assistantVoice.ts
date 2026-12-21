/** Voice input: record in the app, let the server write it down, and put the words in the box. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { notify, reportError } from './actions.js';
import { api, unwrap } from './api.js';
import { t } from './i18n.js';
import { base64, liveWords, startRecorder, type Recorder, type Recording } from './recorder.js';

const MAX_SECONDS = 90;

export type VoicePhase = 'idle' | 'starting' | 'recording' | 'writing';

export function useVoice(onWords: (words: string) => void): {
  phase: Exclude<VoicePhase, 'starting'>;
  seconds: number;
  level: () => number;
  /** What has been heard of the speech still being taken; empty when there is none. */
  live: string;
  /** Live words could not be had this time; the finished recording still works. */
  liveOff: boolean;
  toggle: () => void;
  cancel: () => void;
} {
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [seconds, setSeconds] = useState(0);
  const current = useRef<VoicePhase>('idle');
  const recorder = useRef<Recorder | undefined>(undefined);
  const [live, setLive] = useState('');
  const [liveOff, setLiveOff] = useState(false);
  const stopLive = useRef<() => void>(() => undefined);
  /** Which start is the latest; an earlier one that answers late is thrown away. */
  const attemptNo = useRef(0);
  const words = useRef(onWords);
  useEffect(() => {
    words.current = onWords;
  });
  const move = useCallback((next: VoicePhase) => {
    current.current = next;
    setPhase(next);
  }, []);

  const write = useCallback(
    async ({ sound, heard }: Recording) => {
      move('writing');
      try {
        const text = heard
          ? (
              await unwrap(
                api.assistant.transcribe({ audio: await base64(sound), mime: 'audio/webm' }),
              )
            ).text
          : '';
        if (text === '') notify({ title: t('ai.heardNothing') });
        else words.current(text);
      } catch (e) {
        reportError(e, t('ai.voiceFailed'));
      } finally {
        setLive('');
        move('idle');
      }
    },
    [move],
  );

  const finish = useCallback(
    (save: boolean) => {
      const made = recorder.current;
      recorder.current = undefined;
      stopLive.current();
      if (made === undefined) {
        // Still asking for the microphone.
        attemptNo.current += 1;
        if (current.current === 'starting') move('idle');
      } else if (save) void made.stop().then(write);
      else {
        made.cancel();
        setLive('');
        move('idle');
      }
    },
    [move, write],
  );

  const start = useCallback(async () => {
    attemptNo.current += 1;
    const mine = attemptNo.current;
    move('starting');
    try {
      const made = await startRecorder();
      // Left while the browser was still asking for the microphone.
      if (mine !== attemptNo.current) {
        made.cancel();
        return;
      }
      recorder.current = made;
      stopLive.current = liveWords(
        made,
        async (sound) =>
          (
            await unwrap(
              api.assistant.transcribe({
                audio: await base64(sound),
                mime: 'audio/webm',
                live: true,
              }),
            )
          ).text,
        setLive,
        () => {
          setLiveOff(true);
        },
      );
      setLive('');
      setLiveOff(false);
      setSeconds(0);
      move('recording');
    } catch {
      if (mine !== attemptNo.current) return;
      move('idle');
      notify({ title: t('ai.voiceFailed'), description: t('ai.noMic'), tone: 'danger' });
    }
  }, [move]);

  const toggle = useCallback(() => {
    if (current.current === 'idle') void start();
    else if (current.current === 'recording') finish(true);
  }, [start, finish]);

  const cancel = useCallback(() => {
    finish(false);
  }, [finish]);

  const level = useCallback(() => recorder.current?.level() ?? 0, []);

  useEffect(() => {
    if (phase !== 'recording') return;
    const timer = setInterval(() => {
      setSeconds((n) => n + 1);
    }, 1000);
    const limit = setTimeout(() => {
      finish(true);
    }, MAX_SECONDS * 1000);
    const escape = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') finish(false);
    };
    window.addEventListener('keydown', escape);
    return () => {
      clearInterval(timer);
      clearTimeout(limit);
      window.removeEventListener('keydown', escape);
    };
  }, [phase, finish]);

  // The microphone must not stay on after the tab is closed.
  useEffect(
    () => () => {
      finish(false);
    },
    [finish],
  );

  return {
    phase: phase === 'starting' ? 'idle' : phase,
    seconds,
    level,
    live,
    liveOff,
    toggle,
    cancel,
  };
}
