import test from 'node:test';
import assert from 'node:assert/strict';
test('Android output delay stays manual when the audio route changes', async t => {
  class AudioOutput extends EventTarget {
    paused = true; src = ''; readyState = 4; muted = false; volume = .8; playbackRate = 1;
    starts = 0; pauses = 0; seeks = 0; position = 0;
    get currentTime() { return this.position; } set currentTime(n: number) { this.position = n; this.seeks++; }
    setAttribute() {} removeAttribute() {} load() {}
    async play() { this.paused = false; this.starts++; }
    pause() { this.paused = true; this.pauses++; }
  }
  class Probe {
    static instance: Probe; state = 'suspended'; outputLatency = .28; baseLatency = .02; closed = false;
    constructor() { Probe.instance = this; }
    async resume() { this.state = 'running'; }
    async close() { this.closed = true; this.state = 'closed'; }
    createMediaElementSource() { throw new Error('Native Android audio must not be rerouted'); }
  }
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ Audio: AudioOutput, AudioContext: Probe,
    document: Object.assign(new EventTarget(), { hidden: false }), window: new EventTarget(),
    navigator: { userAgent: 'Android Chrome', mediaDevices: new EventTarget() },
    localStorage: { getItem: () => null, setItem() {} } })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const reports: number[] = [];
  const connection = { session: { code: 'TEST', token: 'test' }, connected: true,
    clock: { ready: true, rtt: 1, offset: 0, now: () => performance.now() },
    device(_active: boolean, delay: number) { reports.push(delay); }, send() {}, onClock() {} };
  const { PlaybackEngine } = await import('../src/sync/playback.js');
  const engine = new PlaybackEngine(connection as any);
  try {
    await engine.unlock();
    await Promise.resolve();
    assert.equal(engine.latencyMs, 0);
    assert.equal(Probe.instance, undefined, 'no automatic timing probe on Android');
    const audio = engine.audio as unknown as AudioOutput;
    await audio.play();
    const before = [audio.starts, audio.pauses, audio.seeks];
    engine.setLatency(123);
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
    let at = performance.now(); t.mock.method(performance, 'now', () => at);
    for (let tick = 0; tick < 3; tick++) { at += 100; (engine as any).control(); }
    assert.equal(engine.latencyMs, 123);
    assert.equal(reports.at(-1), 123);
    assert.deepEqual([audio.starts, audio.pauses, audio.seeks], before);
  } finally {
    engine.dispose();
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key);
    }
  }
});
