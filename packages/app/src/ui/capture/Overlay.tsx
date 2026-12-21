/** The frozen screen with a box to drag, things to black out, and one button that sends. */
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Button } from '@synqroy/ui-kit';
import type { Box, CaptureBridge, OverlayInit } from '../../capture.js';
import { t } from '../i18n.js';
import { listenOnDevice, type Spoken } from '../onDevice.js';
import { base64, liveWords, startRecorder, type Recorder } from '../recorder.js';

const MIN_EDGE = 16;
/** Speech beyond this is not taken: it would be too much to send. */
const MAX_SECONDS = 90;
const WHOLE: Box = { x: 0, y: 0, width: 1, height: 1 };

interface Point {
  readonly x: number;
  readonly y: number;
}

const clamp = (n: number): number => Math.min(1, Math.max(0, n));

/** The box between two points, or grown from the first one when `centred`. */
function between(from: Point, to: Point, centred: boolean): Box {
  const other = centred ? { x: 2 * from.x - to.x, y: 2 * from.y - to.y } : from;
  const x = clamp(Math.min(other.x, to.x));
  const y = clamp(Math.min(other.y, to.y));
  return {
    x,
    y,
    width: clamp(Math.max(other.x, to.x)) - x,
    height: clamp(Math.max(other.y, to.y)) - y,
  };
}

const place = (box: Box): Record<string, string> => ({
  position: 'absolute',
  left: `${String(box.x * 100)}%`,
  top: `${String(box.y * 100)}%`,
  width: `${String(box.width * 100)}%`,
  height: `${String(box.height * 100)}%`,
});

export function Overlay({
  bridge,
  init,
}: {
  readonly bridge: CaptureBridge;
  readonly init: OverlayInit;
}): ReactNode {
  const [area, setArea] = useState<Box | undefined>(init.mode === 'preview' ? WHOLE : undefined);
  const [redactions, setRedactions] = useState<readonly Box[]>([]);
  const [redacting, setRedacting] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [drag, setDrag] = useState<{ from: Point; box: Box }>();
  const surface = useRef<HTMLDivElement>(null);
  const [voice, setVoice] = useState<'waiting' | 'recording' | 'muted' | 'full' | 'failed'>(
    'waiting',
  );
  const [seconds, setSeconds] = useState(0);
  const elapsed = useRef(0);
  const recorder = useRef<Promise<Recorder | undefined> | undefined>(undefined);
  const sent = useRef(false);
  const [heard, setHeard] = useState('');
  const stopLive = useRef<() => void>(() => undefined);
  const spoken = useRef<Promise<Spoken | undefined>>(Promise.resolve(undefined));
  const closed = useRef(false);
  const [here, setHere] = useState(false);

  /** Starts once, with the first area; later changes to the area leave it running. */
  const listen = (): void => {
    if (!init.voice || recorder.current !== undefined) return;
    setVoice('recording');
    recorder.current = startRecorder().then(
      (made) => {
        // Written down on this computer when it can; otherwise the server writes it down.
        spoken.current = listenOnDevice(bridge.speech, made, setHeard).catch(() => undefined);
        void spoken.current.then((onDevice) => {
          if (closed.current) return;
          setHere(onDevice !== undefined);
          stopLive.current =
            onDevice !== undefined
              ? () => undefined
              : liveWords(made, async (sound) => await bridge.hear(await base64(sound)), setHeard);
        });
        return made;
      },
      () => {
        setVoice('failed');
        return undefined;
      },
    );
  };
  const mute = (): void => {
    const next = voice === 'muted' ? 'recording' : 'muted';
    setVoice(next);
    void recorder.current?.then((r) => {
      if (next === 'muted') r?.pause();
      else r?.resume();
    });
  };

  useEffect(() => {
    if (voice !== 'recording') return undefined;
    const timer = setInterval(() => {
      elapsed.current += 1;
      setSeconds(elapsed.current);
      if (elapsed.current < MAX_SECONDS) return;
      setVoice('full');
      void recorder.current?.then((r) => r?.pause());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [voice]);
  // The window closing must not leave the microphone on.
  useEffect(
    () => () => {
      closed.current = true;
      stopLive.current();
      void spoken.current.then((s) => s?.cancel());
      void recorder.current?.then((r) => r?.cancel());
    },
    [],
  );

  const bigEnough =
    area !== undefined &&
    area.width * init.width >= MIN_EDGE &&
    area.height * init.height >= MIN_EDGE;

  const send = (box: Box): void => {
    if (sent.current) return;
    sent.current = true;
    closed.current = true;
    stopLive.current();
    void (async () => {
      const made = await (await recorder.current)?.stop();
      recorder.current = undefined;
      const onDevice = await spoken.current;
      let words: string | undefined;
      try {
        words = await onDevice?.finish();
      } catch {
        // Speech on this computer failed: the recording goes to the server instead.
      }
      const audio =
        words === undefined && made?.heard === true ? await base64(made.sound) : undefined;
      await bridge.done({
        kind: 'send',
        area: box,
        redactions: [...redactions],
        ...(instruction.trim() === '' ? {} : { instruction: instruction.trim() }),
        ...(audio === undefined ? {} : { audio }),
        ...(words === undefined || words === '' ? {} : { spoken: words }),
      });
    })();
  };
  const cancel = (): void => {
    closed.current = true;
    stopLive.current();
    void spoken.current.then((s) => s?.cancel());
    void recorder.current?.then((r) => r?.cancel());
    void bridge.done({ kind: 'cancel' });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const typing = e.target instanceof HTMLInputElement;
      if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      } else if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        if (area !== undefined && bigEnough) send(area);
      } else if (!typing && e.key === 'z' && (e.ctrlKey || e.metaKey)) {
        setRedactions((all) => all.slice(0, -1));
      } else if (!typing && e.key.startsWith('Arrow')) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        listen();
        setArea((box) => {
          const b = box ?? { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
          return {
            ...b,
            x: Math.min(1 - b.width, clamp(b.x + dx / init.width)),
            y: Math.min(1 - b.height, clamp(b.y + dy / init.height)),
          };
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  });

  const point = (e: PointerEvent): Point => {
    const rect = surface.current?.getBoundingClientRect();
    return rect === undefined
      ? { x: 0, y: 0 }
      : {
          x: clamp((e.clientX - rect.left) / rect.width),
          y: clamp((e.clientY - rect.top) / rect.height),
        };
  };

  const shown = drag !== undefined && !redacting ? drag.box : area;
  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: '#000',
        display: 'grid',
        placeItems: 'center',
        userSelect: 'none',
        overflow: 'hidden',
      }}
    >
      <div
        ref={surface}
        aria-label={t('capture.area')}
        role="application"
        style={{
          position: 'relative',
          cursor: 'crosshair',
          touchAction: 'none',
          overflow: 'hidden',
          // As large as fits, keeping the picture's shape, so fractions match its pixels.
          width: `min(100vw, ${String((100 * init.width) / init.height)}vh)`,
          aspectRatio: `${String(init.width)} / ${String(init.height)}`,
        }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          const from = point(e);
          setDrag({ from, box: { ...from, width: 0, height: 0 } });
        }}
        onPointerMove={(e) => {
          if (drag !== undefined) {
            setDrag({ from: drag.from, box: between(drag.from, point(e), e.altKey) });
          }
        }}
        onPointerUp={() => {
          if (drag === undefined) return;
          const { box } = drag;
          setDrag(undefined);
          if (box.width * init.width < 2 || box.height * init.height < 2) return;
          if (redacting) setRedactions((all) => [...all, box]);
          else {
            setArea(box);
            listen();
          }
        }}
      >
        <img
          src={init.image}
          alt=""
          draggable={false}
          style={{ width: '100%', height: '100%', display: 'block' }}
          onLoad={() => {
            void bridge.ready();
          }}
        />
        {shown === undefined ? (
          <div style={{ position: 'absolute', inset: 0, background: 'rgb(0 0 0 / 35%)' }} />
        ) : (
          <div
            style={{
              ...place(shown),
              outline: '1px solid #fff',
              boxShadow: '0 0 0 100vmax rgb(0 0 0 / 45%)',
            }}
          />
        )}
        {[...redactions, ...(drag !== undefined && redacting ? [drag.box] : [])].map((box, i) => (
          <div key={i} style={{ ...place(box), background: '#000' }} />
        ))}
      </div>
      <div
        style={{
          position: 'fixed',
          insetBlockEnd: 24,
          display: 'grid',
          gap: 8,
          justifyItems: 'center',
          padding: 12,
          borderRadius: 10,
          background: '#1b1e23',
          color: '#f2f4f7',
          fontSize: 13,
          maxInlineSize: 'calc(100vw - 32px)',
        }}
      >
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
          <Button
            variant={redacting ? 'primary' : 'secondary'}
            onPress={() => {
              setRedacting(!redacting);
            }}
          >
            {redacting ? t('capture.redacting') : t('capture.redact')}
          </Button>
          <Button
            variant="secondary"
            isDisabled={redactions.length === 0}
            onPress={() => {
              setRedactions((all) => all.slice(0, -1));
            }}
          >
            {t('capture.undoRedact')}
          </Button>
          <input
            aria-label={t('capture.instruction')}
            placeholder={t('capture.instruction')}
            value={instruction}
            maxLength={500}
            onChange={(e) => {
              setInstruction(e.target.value);
            }}
            style={{ minInlineSize: 220, padding: '4px 8px', borderRadius: 6 }}
          />
          {(voice === 'recording' || voice === 'muted') && (
            <Button variant={voice === 'muted' ? 'primary' : 'secondary'} onPress={mute}>
              {voice === 'muted' ? t('capture.unmute') : t('capture.mute')}
            </Button>
          )}
          <Button
            variant="secondary"
            onPress={() => {
              send(WHOLE);
            }}
          >
            {t('capture.whole')}
          </Button>
          <Button
            variant="primary"
            isDisabled={!bigEnough}
            onPress={() => {
              if (area !== undefined) send(area);
            }}
          >
            {t('capture.send')}
          </Button>
          <Button variant="secondary" onPress={cancel}>
            {t('capture.cancel')}
          </Button>
        </div>
        {voice !== 'waiting' && (
          <div role="status">
            {voice === 'failed'
              ? t('capture.noMic')
              : t(
                  voice === 'recording'
                    ? 'capture.listening'
                    : voice === 'muted'
                      ? 'capture.muted'
                      : 'capture.voiceFull',
                  { seconds },
                )}
          </div>
        )}
        {heard !== '' && (
          <div aria-live="polite" style={{ maxInlineSize: 640, textAlign: 'center' }}>
            {t('capture.heard', { words: heard })}
          </div>
        )}
        <div style={{ opacity: 0.8, textAlign: 'center' }}>
          {t(
            init.voice
              ? here
                ? 'capture.privacyHere'
                : 'capture.privacyVoice'
              : 'capture.privacy',
            {
              provider: init.provider ?? t('capture.server'),
            },
          )}
        </div>
        <div style={{ opacity: 0.6 }}>
          {shown === undefined
            ? t('capture.hint')
            : t('capture.size', {
                width: String(Math.round(shown.width * init.width)),
                height: String(Math.round(shown.height * init.height)),
              })}
        </div>
      </div>
    </div>
  );
}
