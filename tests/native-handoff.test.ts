import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import type { RoomSnapshot } from '../shared/protocol.js';

test('the first-touch handler and Enable button share one native unlock without cancelling playback', async () => {
  const originals = new Map<string, PropertyDescriptor | undefined>(), outputs: NativeAudio[] = [];
  class NativeAudio extends EventTarget {
    paused = true; readyState = 4; seeking = false; playbackRate = 1; muted = false; volume = .8; currentTime = 0;
    private source = ''; pending: { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } | null = null;
    constructor() { super(); outputs.push(this); }
    get src() { return this.source; }
    set src(value: string) {
      this.pending?.reject(new DOMException('Source replaced during play()', 'AbortError')); this.pending = null; this.source = value;
    }
    setAttribute() {} removeAttribute() {} load() {}
    play() {
      if (!this.pending) {
        let resolve!: () => void, reject!: (error: Error) => void;
        const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
        this.pending = { promise, resolve, reject };
      }
      return this.pending.promise;
    }
    pause() { this.paused = true; }
  }
  for (const [key, value] of Object.entries({ Audio: NativeAudio, document: Object.assign(new EventTarget(), { hidden: true }),
    window: new EventTarget(), navigator: { userAgent: 'Android Chrome' }, localStorage: { getItem: () => null, setItem() {} } })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  const { PlaybackEngine } = await import('../src/sync/playback.js');
  const engine = new PlaybackEngine({ session: { code: 'TEST', token: 'test' }, device() {} } as any);
  try {
    const results = Promise.allSettled([engine.unlock(), engine.unlock()]);
    for (const output of outputs) output.pending?.resolve();
    assert.deepEqual((await results).map(result => result.status), ['fulfilled', 'fulfilled']);
    assert.equal(engine.enabled, true);
  } finally {
    engine.dispose();
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key);
    }
  }
});

for (const ending of ['pause', 'blocked playback']) test(`locked Android keeps its native player through Next and cleans up on ${ending}`, async t => {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  let gesture = true;
  class NativeAudio extends EventTarget {
    paused = true; readyState = 4; seeking = false; playbackRate = 1;
    muted = false; volume = .8; src = ''; currentTime = 0; unlocked = false;
    start: Promise<void> | null = null;
    setAttribute() {} removeAttribute() {} load() { this.paused = true; this.currentTime = 0; }
    async play() {
      if (!gesture && !this.unlocked) throw new DOMException('A tap is required', 'NotAllowedError');
      this.unlocked = true; this.paused = false;
      if (this.start) await this.start;
      this.dispatchEvent(new Event('playing'));
    }
    pause() { this.paused = true; }
  }
  const document = Object.assign(new EventTarget(), { hidden: true });
  for (const [key, value] of Object.entries({ Audio: NativeAudio, document, window: new EventTarget(),
    navigator: { userAgent: 'Android Chrome' }, localStorage: { getItem: () => null, setItem() {} } })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  let at = 1000; t.mock.method(performance, 'now', () => at);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: any[] = [];
  const connection = { session: { code: 'TEST', token: 'test' }, connected: true,
    clock: { ready: true, rtt: 1, offset: 0, now: () => at, localTime: (n: number) => n },
    send(message: any) { sent.push(message); }, device() {}, recover() {}, action() {}, onClock() {} };
  const { PlaybackEngine } = await import('../src/sync/playback.js');
  const engine = new PlaybackEngine(connection as any);
  const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  try {
    await engine.unlock(); gesture = false;
    engine.loader.currentId = 'a'; engine.audio.src = 'blob:a'; await engine.audio.play();
    const previous = engine.audio;
    engine.loader.load = async track => `blob:${track.id}`;
    const room: RoomSnapshot = { code: 'TEST', title: 'Native handoff', tracks: [{ id: 'b', title: 'B', artist: '', album: '',
      duration: 120, bytes: 1, mime: 'audio/wav', artwork: null, uploadedBy: '' }],
      listeners: [], queue: [], nextTrackId: null, shuffle: false, history: ['a', 'b'], historyIndex: 1, playedIds: ['a', 'b'],
      serverTime: at, timeline: { version: 2, status: 'preparing', trackId: 'b', position: 0, anchorTime: at, pauseAt: null } };
    await engine.apply(room);
    assert.equal(previous.paused, false, 'preparation must not release the only active native player');
    assert.ok(previous.volume > 0, 'retain real native playback while the replacement is preparing');
    assert.notEqual(engine.audio, previous, 'prepare the replacement independently');
    assert.equal(engine.audio.paused, true, 'the replacement must still wait for the shared deadline');
    assert.equal(sent.filter(message => message.type === 'ready').length, 1);
    let began!: () => void;
    (engine.audio as unknown as NativeAudio).start = new Promise(resolve => { began = resolve; });
    await engine.apply({ ...room, timeline: { ...room.timeline, status: 'playing', anchorTime: at + 200 } });
    at += 200; connection.onClock(); await flush();
    assert.equal(previous.paused, false, 'do not retire the current output before play() resolves');
    began(); await flush();
    assert.equal(previous.paused, true);
    assert.equal(engine.audio.paused, false);
    assert.equal(engine.enabled, true, 'the standby element must be unlocked during the original tap');
    // A second transition exercises reuse, and an explicit pause must stop both outputs.
    const current = engine.audio;
    await engine.apply({ ...room, tracks: [{ ...room.tracks[0], id: 'c' }], timeline: { ...room.timeline, version: 3, trackId: 'c' } });
    assert.equal(current.paused, false);
    engine.setVolume(0);
    assert.equal(current.muted, true, 'Mute must include the still-playing stream during a handoff');
    assert.equal(engine.audio.muted, true);
    engine.setVolume(.8);
    assert.equal(current.volume, .8);
    assert.equal(current.muted, false);
    if (ending === 'pause') engine.pause();
    else {
      (engine.audio as unknown as NativeAudio).unlocked = false;
      await engine.apply({ ...room, tracks: [{ ...room.tracks[0], id: 'c' }],
        timeline: { ...room.timeline, version: 3, trackId: 'c', status: 'playing', anchorTime: at + 200 } });
      at += 200; connection.onClock(); await flush();
      assert.equal(engine.enabled, false, 'a browser rejection must not leave the previous track playing');
      assert.equal(engine.metrics.state, 'enable audio');
    }
    assert.equal(current.paused, true); assert.equal(engine.audio.paused, true);
    at += 1000; connection.onClock(); await flush();
    assert.equal(engine.audio.paused, true, 'a cancelled handoff cannot restart after Pause');
  } finally {
    engine.dispose();
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key);
    }
  }
});
