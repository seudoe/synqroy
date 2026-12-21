import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveWords, type Recorder } from './recorder.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function recording() {
  const state = { size: 0, heard: false };
  const made = {
    soFar: () => ({ sound: new Blob([new Uint8Array(state.size)]), heard: state.heard }),
  } as unknown as Recorder;
  return { state, made };
}

describe('words while speaking', () => {
  it('writes down only new speech, and stops showing once stopped', async () => {
    const { state, made } = recording();
    const shown: string[] = [];
    let asked = 0;
    const stop = liveWords(
      made,
      () => Promise.resolve(`take ${String((asked += 1))}`),
      (words) => shown.push(words),
    );
    state.size = 10;
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked).toBe(0); // silence

    state.heard = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(shown).toEqual(['take 1']); // nothing new since

    state.size = 20;
    await vi.advanceTimersByTimeAsync(5000);
    expect(shown).toEqual(['take 1', 'take 2']);

    stop();
    state.size = 30;
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked).toBe(2);
  });

  it('tries again after a failure, and gives up after three in a row', async () => {
    const { state, made } = recording();
    state.size = 10;
    state.heard = true;
    const write = vi.fn(() => Promise.reject(new Error('no')));
    const gaveUp = vi.fn();
    liveWords(made, write, () => undefined, gaveUp);
    await vi.advanceTimersByTimeAsync(2000);
    for (let size = 20; size <= 100; size += 10) {
      state.size = size;
      await vi.advanceTimersByTimeAsync(6000);
    }
    expect(write).toHaveBeenCalledTimes(3);
    expect(gaveUp).toHaveBeenCalledTimes(1);
  });
});
