import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DriftController } from '../src/sync/controller.js';
import { ServerClock } from '../src/sync/clock.js';
import type { RoomSnapshot } from '../shared/protocol.js';

test('drift outside the per-device 5ms budget is never labeled synchronized', () => {
  for (const drift of [-.012, -.006, .006, .012]) {
    const result = new DriftController().step(drift, .1, 1000);
    assert.notEqual(result.state, 'synced');
    assert.equal(result.hard, false);
  }
});

test('even large persistent drift never requests a seek or a fade', () => {
  const controller = new DriftController(); let previous = 1;
  for (let i = 1; i <= 1000; i++) {
    const result = controller.step(2, .1, i * 100);
    assert.equal(result.hard, false, 'uninterrupted playback takes precedence over jumping the track');
    assert.ok(result.rate >= .9775 && result.rate <= 1.0225);
    assert.ok(Math.abs(result.rate - previous) <= .000901, 'speed changes must be gradual');
    previous = result.rate;
  }
});

test('opposing device clocks remain within 10ms in a ten-minute timing simulation', () => {
  const devices = [-1, 1].map(sign => ({ controller: new DriftController(), drift: sign * .003, ppm: sign * .0002 }));
  let largestSpread = 0;
  for (let i = 1; i <= 6000; i++) {
    for (const [index, device] of devices.entries()) {
      const noise = Math.sin(i * 1.7 + index) * .0005;
      const result = device.controller.step(device.drift + noise, .1, i * 100);
      assert.equal(result.hard, false);
      device.drift += ((1 + device.ppm) * result.rate - 1) * .1;
    }
    largestSpread = Math.max(largestSpread, Math.abs(devices[0].drift - devices[1].drift));
  }
  console.log(`Ten-minute simulated maximum pairwise drift: ${(largestSpread * 1000).toFixed(2)}ms`);
  assert.ok(largestSpread <= .010, `pairwise drift was ${largestSpread * 1000}ms`);
});

test('a 40ms start error converges below 5ms within five seconds without jumps', () => {
  for (const initial of [-.04, .04]) {
    const controller = new DriftController(); let drift = initial; let previous = 1;
    for (let tick = 1; tick <= 50; tick++) {
      const result = controller.step(drift, .1, tick * 100);
      assert.equal(result.hard, false);
      assert.ok(Math.abs(result.rate - previous) <= .000901, 'retain the continuous speed ramp');
      drift += (result.rate - 1) * .1;
      previous = result.rate;
    }
    assert.ok(Math.abs(drift) < .005, `remaining drift: ${(drift * 1000).toFixed(2)}ms`);
  }
});

test('a 130ms gap closes below 5ms within ten seconds with a continuous speed ramp', () => {
  for (const initial of [-.130, .130]) {
    const controller = new DriftController(); let drift = initial, previous = 1;
    for (let tick = 1; tick <= 100; tick++) {
      const result = controller.step(drift, .1, tick * 100);
      assert.equal(result.hard, false);
      assert.ok(result.rate >= .9775 && result.rate <= 1.0225);
      assert.ok(Math.abs(result.rate - previous) <= .000901, 'speed must stay continuous');
      drift += (result.rate - 1) * .1; previous = result.rate;
    }
    assert.ok(Math.abs(drift) < .005, `remaining gap: ${(drift * 1000).toFixed(2)}ms`);
    assert.ok(Math.abs(controller.rate - 1) <= .005, 'return to the gentle correction range near alignment');
    let overshoot = 0;
    for (let tick = 101; tick <= 300; tick++) {
      const result = controller.step(drift, .1, tick * 100);
      drift += (result.rate - 1) * .1;
      overshoot = Math.max(overshoot, initial > 0 ? -drift : drift);
    }
    assert.ok(overshoot < .002, 'braking must avoid a correction that swings past alignment');
  }
});

test('a 500ms gap recovers 1.5 times faster within the continuous rate bound', () => {
  for (const initial of [-.5, .5]) {
    const controller = new DriftController(); let drift = initial, previous = 1;
    for (let tick = 1; tick <= 265; tick++) {
      const result = controller.step(drift, .1, tick * 100);
      assert.equal(result.hard, false);
      assert.ok(result.rate >= .9775 && result.rate <= 1.0225);
      assert.ok(Math.abs(result.rate - previous) <= .000901);
      drift += (result.rate - 1) * .1; previous = result.rate;
    }
    assert.ok(Math.abs(drift) < .005, `remaining gap: ${drift * 1000}ms`);
  }
});

test('changing output delay, recovering and correcting drift never interrupt an already playing track', async t => {
  class AudioOutput extends EventTarget {
    paused = true; readyState = 4; seeking = false; muted = false; volume = .8; src = '';
    playbackRate = 1; preload = ''; preservesPitch = true;
    starts = 0; pauses = 0; seeks = 0;
    private position = 0; private changed = performance.now();
    get currentTime() { return this.position + (this.paused ? 0 : (performance.now() - this.changed) / 1000 * this.playbackRate); }
    set currentTime(value: number) { this.position = value; this.changed = performance.now(); this.seeks++; }
    setAttribute() {} removeAttribute() {} load() {}
    async play() { this.changed = performance.now(); this.paused = false; this.starts++; }
    pause() { this.position = this.currentTime; this.changed = performance.now(); this.paused = true; this.pauses++; }
  }
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ Audio: AudioOutput,
    document: Object.assign(new EventTarget(), { hidden: false }), window: new EventTarget(), navigator: {},
    localStorage: { getItem: () => null, setItem() {} } })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const reports: any[] = [];
  const connection = { session: { code: 'TEST', token: 'test' }, connected: true,
    clock: { ready: true, rtt: 1, offset: 0, now: () => performance.now(), localTime: (at: number) => at },
    send(message: any) { if (message.type === 'report') reports.push(message); }, device() {}, recover() {}, action() {}, onClock() {} };
  const { PlaybackEngine } = await import('../src/sync/playback.js');
  const engine = new PlaybackEngine(connection as any);
  try {
    assert.equal(engine.audio.preservesPitch, false, 'small rate corrections must reach the resampler instead of the pitch-preserving dead zone');
    engine.enabled = true; engine.loader.currentId = 'a';
    const room: RoomSnapshot = { code: 'TEST', title: 'Smooth', tracks: [{ id: 'a', title: 'A', artist: '', album: '',
      bytes: 1, duration: 600, mime: 'audio/wav', artwork: null, uploadedBy: '' }],
      listeners: [], shuffle: false, history: ['a'], historyIndex: 0, playedIds: ['a'], queue: [], nextTrackId: null,
      serverTime: performance.now(), timeline: { version: 1, trackId: 'a', status: 'playing', position: 0, anchorTime: performance.now() - 2000, pauseAt: null } };
    const audio = engine.audio as unknown as AudioOutput;
    const preparing: RoomSnapshot = { ...room, timeline: { ...room.timeline, status: 'preparing', position: 0 } };
    await engine.apply(preparing);
    const preparedSeeks = audio.seeks;
    const commit: RoomSnapshot = { ...room, timeline: { ...room.timeline, anchorTime: performance.now() + 150 } };
    await engine.apply(commit);
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.equal(audio.seeks, preparedSeeks, 'ready audio must not seek again at its scheduled start');
    room.timeline.version++;
    await engine.apply(room);
    await new Promise(resolve => setTimeout(resolve, 180));
    const before = { starts: audio.starts, pauses: audio.pauses, seeks: audio.seeks, volume: audio.volume };
    engine.setLatency(700);
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.equal(audio.seeks, before.seeks, 'Bluetooth adjustment must not jump the audio');
    assert.equal(audio.volume, before.volume, 'Bluetooth adjustment must not fade the audio');
    await engine.apply(room, true);
    engine.setConnected(false); engine.setConnected(true);
    await engine.apply(room, true);
    let at = performance.now(); t.mock.method(performance, 'now', () => at);
    // Simulate a large timing error without touching the audio stream.
    room.timeline.anchorTime -= 2500;
    const beforeReports = reports.length;
    for (let i = 0; i < 100; i++) { at += 100; connection.onClock(); }
    assert.equal(reports.length - beforeReports, 100, 'fresh clock samples must run correction every 100ms even without interval callbacks');
    const correctingRate = audio.playbackRate;
    assert.notEqual(correctingRate, 1);
    engine.setLatency(650);
    assert.equal(audio.playbackRate, correctingRate, 'latency updates must preserve ongoing drift correction');
    (globalThis.document as any).hidden = true;
    globalThis.document.dispatchEvent(new Event('visibilitychange'));
    assert.equal(audio.playbackRate, correctingRate, 'locking the phone must not disable correction');
    engine.metrics.driftMs = null; at += 100; (engine as any).control();
    assert.notEqual(engine.metrics.driftMs, null, 'hidden playback must continue checking drift');
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.equal(audio.starts, before.starts); assert.equal(audio.pauses, before.pauses);
    assert.equal(audio.seeks, before.seeks); assert.equal(audio.volume, before.volume);
    assert.equal(audio.paused, false);
  } finally {
    engine.dispose();
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('100ms clock samples keep offset correction bounded by elapsed time', () => {
  const clock = new ServerClock();
  for (let i = 0; i < 3; i++) clock.record(i * 100, i * 100 + 20, i * 100 + 10, i * 100 + 10);
  assert.equal(clock.ready, true);
  for (let i = 3; i < 100; i++) {
    const before = clock.offset;
    clock.record(i * 100, i * 100 + 20, i * 100 + 15, i * 100 + 15);
    assert.ok(Math.abs(clock.offset - before) <= .100001, 'faster polling must not amplify clock corrections');
  }
  const before = clock.offset;
  clock.record(10_000, 10_800, 10_700, 10_700);
  assert.equal(clock.offset, before, 'a ping spike must not jump the clock');
});
