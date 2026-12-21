/** `utilityProcess` entry: the speech recognizer, behind a message port to main. */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { MessageEvent } from 'electron';

interface Stream {
  acceptWaveform(w: { sampleRate: number; samples: Float32Array }): void;
  inputFinished(): void;
}
interface Recognizer {
  createStream(): Stream;
  isReady(s: Stream): boolean;
  decode(s: Stream): void;
  getResult(s: Stream): { text: string };
}
interface Sherpa {
  OnlineRecognizer: new (config: object) => Recognizer;
}

type Incoming =
  | { readonly type: 'init'; readonly dir: string }
  | { readonly type: 'open'; readonly id: string }
  | { readonly type: 'audio'; readonly id: string; readonly seq: number; samples: Float32Array }
  | { readonly type: 'close'; readonly id: string; readonly seq?: number; readonly keep: boolean };

const port = process.parentPort;
const streams = new Map<string, Stream>();
let recognizer: Recognizer | undefined;

const CHUNK = 'chunk-16-left-128.int8.onnx';

port.on('message', (e: MessageEvent) => {
  const m = e.data as Incoming;
  try {
    if (m.type === 'init') {
      const sherpa = createRequire(__filename)('sherpa-onnx-node') as Sherpa;
      const file = (kind: string): string => join(m.dir, `${kind}-epoch-99-avg-1-${CHUNK}`);
      recognizer = new sherpa.OnlineRecognizer({
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          transducer: {
            encoder: file('encoder'),
            decoder: file('decoder'),
            joiner: file('joiner'),
          },
          tokens: join(m.dir, 'tokens.txt'),
          numThreads: 2,
          provider: 'cpu',
          debug: 0,
        },
        decodingMethod: 'greedy_search',
        enableEndpoint: 0,
      });
      port.postMessage({ type: 'ready' });
      return;
    }
    if (recognizer === undefined) return;
    const heard = (stream: Stream): string => {
      while (recognizer?.isReady(stream) === true) recognizer.decode(stream);
      return recognizer?.getResult(stream).text ?? '';
    };
    if (m.type === 'open') {
      streams.set(m.id, recognizer.createStream());
    } else if (m.type === 'audio') {
      const stream = streams.get(m.id);
      if (stream === undefined) return;
      stream.acceptWaveform({ sampleRate: 16000, samples: m.samples });
      port.postMessage({ type: 'text', seq: m.seq, text: heard(stream) });
    } else {
      const stream = streams.get(m.id);
      streams.delete(m.id);
      if (stream === undefined || !m.keep || m.seq === undefined) return;
      // A little silence so the last word is not left waiting for more.
      stream.acceptWaveform({ sampleRate: 16000, samples: new Float32Array(6400) });
      stream.inputFinished();
      port.postMessage({ type: 'text', seq: m.seq, text: heard(stream) });
    }
  } catch (error) {
    port.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : 'Speech failed.',
    });
  }
});
