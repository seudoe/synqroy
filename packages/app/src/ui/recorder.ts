/** The microphone, for every place that takes speech: record, pause, and say how loud it is. */

/** Below this the room was silent; a speech model tends to make words up from silence. */
export const HEARD_LEVEL = 0.01;

export interface Recording {
  readonly sound: Blob;
  /** Whether anything louder than a quiet room came in. */
  readonly heard: boolean;
}

export interface Recorder {
  /** How loud the last moment was, from 0 to 1. */
  level(): number;
  /** Everything recorded up to now. */
  soFar(): Recording;
  /** Hears the sound as 16 kHz mono samples while recording (not while paused). */
  tap(listener: (samples: Float32Array) => void): () => void;
  pause(): void;
  resume(): void;
  stop(): Promise<Recording>;
  cancel(): void;
}

/** Throws when there is no microphone or it was refused. */
export async function startRecorder(): Promise<Recorder> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const release = (): void => {
    for (const track of stream.getTracks()) track.stop();
  };
  let made: MediaRecorder;
  try {
    // Small enough that a minute and a half stays under what may be sent.
    made = new MediaRecorder(stream, { mimeType: 'audio/webm', audioBitsPerSecond: 32_000 });
  } catch (e) {
    release();
    throw e;
  }
  const parts: Blob[] = [];
  made.ondataavailable = (e) => {
    parts.push(e.data);
  };

  // Without a meter, assume there was something to hear.
  let peak = 0;
  let meter: { context: AudioContext; analyser: AnalyserNode } | undefined;
  const taps = new Set<(samples: Float32Array) => void>();
  try {
    // At 16 kHz, which is what speech recognition takes; the browser does the resampling.
    const context = new AudioContext({ sampleRate: 16_000 });
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    const source = context.createMediaStreamSource(stream);
    source.connect(analyser);
    try {
      await context.audioWorklet.addModule(new URL('pcm-tap.js', document.baseURI).href);
      const tapper = new AudioWorkletNode(context, 'synqroy-tap');
      tapper.port.onmessage = (e: MessageEvent<Float32Array>) => {
        if (taps.size === 0 || made.state !== 'recording') return;
        for (const listener of taps) listener(e.data);
      };
      // Connected only so that it runs; it writes nothing, so nothing is heard.
      source.connect(tapper);
      tapper.connect(context.destination);
    } catch {
      // No samples for speech on this computer; the recording still works.
    }
    meter = { context, analyser };
  } catch {
    peak = 1;
  }
  const samples = new Float32Array(1024);
  const level = (): number => {
    if (meter === undefined || made.state !== 'recording') return 0;
    meter.analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const x of samples) sum += x * x;
    const now = Math.sqrt(sum / samples.length);
    peak = Math.max(peak, now);
    return Math.min(1, now);
  };
  // Looked at even when nothing draws it, so `heard` is right.
  const watch = setInterval(level, 100);

  const end = (): void => {
    clearInterval(watch);
    release();
    void meter?.context.close();
  };

  const soFar = (): Recording => ({
    sound: new Blob(parts, { type: 'audio/webm' }),
    heard: peak >= HEARD_LEVEL,
  });

  // In pieces, so what has been said can be looked at before the end.
  made.start(500);
  return {
    level,
    soFar,
    tap: (listener) => {
      taps.add(listener);
      return () => {
        taps.delete(listener);
      };
    },
    pause: () => {
      if (made.state === 'recording') made.pause();
    },
    resume: () => {
      if (made.state === 'paused') made.resume();
    },
    stop: () =>
      new Promise((resolve) => {
        const finish = (): void => {
          end();
          resolve(soFar());
        };
        if (made.state === 'inactive') finish();
        else {
          made.onstop = finish;
          made.stop();
        }
      }),
    cancel: () => {
      made.ondataavailable = null;
      if (made.state !== 'inactive') made.stop();
      end();
    },
  };
}

const FIRST_PREVIEW_MS = 600;
const PREVIEW_EVERY_MS = 1000;
/** After a refusal or a lost connection, how long to wait and how often to try. */
const RETRY_MS = 5000;
const MAX_FAILURES = 3;

/**
 * Shows the words while they are being said, by writing down the recording so far now and then.
 * One at a time. It waits after a failure and gives up quietly after several in a row: the
 * finished recording is what counts.
 * Returns the way to stop.
 */
export function liveWords(
  made: Recorder,
  write: (sound: Blob) => Promise<string>,
  show: (words: string) => void,
  onGiveUp: () => void = () => undefined,
): () => void {
  let over = false;
  let busy = false;
  let sent = 0;
  let failures = 0;
  let due = Date.now() + FIRST_PREVIEW_MS;
  const timer = setInterval(() => {
    if (busy || Date.now() < due) return;
    const { sound, heard } = made.soFar();
    if (!heard || sound.size === sent) return;
    busy = true;
    sent = sound.size;
    due = Date.now() + PREVIEW_EVERY_MS;
    write(sound)
      .then((words) => {
        failures = 0;
        if (!over && words !== '') show(words);
      })
      .catch(() => {
        failures += 1;
        due = Date.now() + RETRY_MS;
        if (failures >= MAX_FAILURES) {
          stop();
          onGiveUp();
        }
      })
      .finally(() => {
        busy = false;
      });
  }, 200);
  function stop(): void {
    over = true;
    clearInterval(timer);
  }
  return stop;
}

export function base64Bytes(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

export async function base64(blob: Blob): Promise<string> {
  return base64Bytes(new Uint8Array(await blob.arrayBuffer()));
}
