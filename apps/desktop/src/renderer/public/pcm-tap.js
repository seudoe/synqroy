/* global AudioWorkletProcessor, registerProcessor -- worklet scope, not the page */
// Passes the microphone's samples to the page, in pieces of about an eighth of a second.
class Tap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.parts = [];
    this.size = 0;
  }
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel === undefined) return true;
    this.parts.push(channel.slice());
    this.size += channel.length;
    if (this.size >= 2048) {
      const out = new Float32Array(this.size);
      let at = 0;
      for (const part of this.parts) {
        out.set(part, at);
        at += part.length;
      }
      this.parts = [];
      this.size = 0;
      this.port.postMessage(out, [out.buffer]);
    }
    return true;
  }
}
registerProcessor('synqroy-tap', Tap);
