import test from 'node:test';
import assert from 'node:assert/strict';
import { browserOutputLatency, OutputLatencyEstimator } from '../src/sync/output-latency.js';

test('browser output estimates include graph processing only when audio uses that graph', () => {
  const context = { state: 'running', outputLatency: .28, baseLatency: .02 };
  assert.equal(browserOutputLatency(context, false), 280, 'native phone audio must not add an unrelated graph buffer');
  assert.equal(browserOutputLatency(context, true), 300);
  assert.equal(browserOutputLatency({ ...context, outputLatency: .012 }, false), 12);
});

test('missing, suspended or invalid hardware timing does not pretend the output delay is zero', () => {
  for (const context of [null, { state: 'suspended', outputLatency: .3 }, { state: 'running' },
    ...[0, -1, NaN, Infinity, 3].map(outputLatency => ({ state: 'running', outputLatency }))]) {
    assert.equal(browserOutputLatency(context, false), null);
  }
  assert.equal(browserOutputLatency({ get state() { throw new Error('Unavailable'); } }, false), null);
});

test('automatic estimation follows stable route changes while suppressing one-off spikes', () => {
  const estimator = new OutputLatencyEstimator();
  assert.equal(estimator.sample(null), null);
  assert.equal(estimator.sample(15), 15);
  estimator.sample(15); estimator.sample(15);
  assert.equal(estimator.sample(700), 15, 'one noisy reading must not change compensation');
  assert.equal(estimator.sample(700), 700, 'a repeated Bluetooth delay updates automatically');
  assert.equal(estimator.sample(null), 700, 'suspended probes preserve the last valid estimate');
  estimator.sample(12); assert.equal(estimator.sample(12), 12, 'wired reconnection can lower compensation');
  estimator.reset(); assert.equal(estimator.sample(null), null);
});

test('Android automatic output changes notify the server without rerouting, restarting or seeking native audio', async t => {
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
    engine.setAutomaticLatency(30); await engine.unlock();
    assert.equal(engine.latencyMs, 280); assert.equal(engine.metrics.latencySource, 'automatic');
    const audio = engine.audio as unknown as AudioOutput;
    await audio.play(); const before = [audio.starts, audio.pauses, audio.seeks];
    Probe.instance.outputLatency = .7;
    let at = performance.now(); t.mock.method(performance, 'now', () => at);
    for (let tick = 0; tick < 3; tick++) { at += 100; (engine as any).control(); }
    assert.equal(engine.latencyMs, 700); assert.equal(reports.at(-1), 700);
    engine.setLatency(123); Probe.instance.outputLatency = .012;
    (engine as any).sampleOutputLatency();
    assert.equal(engine.latencyMs, 123); assert.equal(engine.metrics.latencySource, 'manual');
    engine.setAutomaticLatency(123);
    assert.equal(engine.latencyMs, 12); assert.equal(engine.metrics.latencySource, 'automatic');
    assert.deepEqual([audio.starts, audio.pauses, audio.seeks], before);
    Probe.instance.state = 'suspended'; (engine as any).sampleOutputLatency();
    assert.equal(engine.latencyMs, 12, 'temporary probe suspension must not drop compensation to zero');
    engine.dispose(); assert.equal(Probe.instance.closed, true);
  } finally {
    engine.dispose();
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key);
    }
  }
});
