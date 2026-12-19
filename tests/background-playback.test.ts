import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import type { RoomSnapshot } from '../shared/protocol.js';

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

for (const mode of ['already locked', 'lock during transition', 'all timers suspended']) test(`next track becomes ready with suspended fade timers (${mode})`, async t => {
  const hidden = mode !== 'lock during transition';
  const originals = new Map<string, PropertyDescriptor | undefined>();
  class AudioOutput extends EventTarget {
    paused = false; readyState = 4; seeking = false; playbackRate = 1;
    starts = 0;
    muted = false; volume = .8; src = 'blob:a'; currentTime = 10;
    setAttribute() {} removeAttribute() {} load() { this.paused = true; this.currentTime = 0; }
    async play() { this.paused = false; this.starts++; }
    pause() { this.paused = true; }
  }
  const document = Object.assign(new EventTarget(), { hidden });
  for (const [key, value] of Object.entries({ Audio: AudioOutput, document, window: new EventTarget(), navigator: {},
    localStorage: { getItem: () => null, setItem() {} } })) {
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
  let preparing: Promise<void> | undefined;
  try {
    engine.enabled = true; engine.loader.currentId = 'a';
    let finishDownload!: (url: string) => void;
    const download = new Promise<string>(resolve => { finishDownload = resolve; });
    engine.loader.load = () => download;
    const room: RoomSnapshot = { code: 'TEST', title: 'Background', tracks: [{ id: 'b', title: 'B', artist: '', album: '',
      duration: 120, bytes: 1, mime: 'audio/wav', artwork: null, uploadedBy: '' }],
      listeners: [], queue: [], nextTrackId: null, shuffle: false, history: ['a', 'b'], historyIndex: 1, playedIds: ['a', 'b'],
      serverTime: at, timeline: { version: 2, status: 'preparing', trackId: 'b', position: 0, anchorTime: at, pauseAt: null } };
    preparing = engine.apply(room); await flush();
    assert.equal(engine.audio.paused, false, 'keep the current media session playing while the next track downloads');
    finishDownload('blob:b'); await flush();
    if (!hidden) { document.hidden = true; document.dispatchEvent(new Event('visibilitychange')); await flush(); }
    assert.equal(sent.filter(message => message.type === 'ready').length, 1, 'background readiness must not depend on fade timer callbacks');
    await preparing;
    await engine.apply({ ...room, timeline: { ...room.timeline, status: 'playing', anchorTime: at + 200 } });
    assert.equal(engine.audio.paused, true, 'preserve the shared start deadline');
    at += 200;
    if (mode === 'all timers suspended') connection.onClock(); else t.mock.timers.tick(200);
    await flush();
    assert.equal(engine.audio.paused, false); assert.ok(engine.audio.volume > 0);
    connection.onClock();
    assert.equal((engine.audio as unknown as AudioOutput).starts, 1, 'clock and timer paths must not start the track twice');
    assert.equal(document.hidden, true, 'no unlock or foreground event was needed');
    let finishNextDownload!: (url: string) => void;
    engine.loader.load = () => new Promise(resolve => { finishNextDownload = resolve; });
    engine.audio.currentTime = 10;
    const nextRoom: RoomSnapshot = { ...room, tracks: [{ ...room.tracks[0], id: 'c' }],
      timeline: { ...room.timeline, version: 3, trackId: 'c', status: 'playing', anchorTime: at - 1000 } };
    const nextApply = engine.apply(nextRoom); await flush();
    at += 100; connection.onClock();
    assert.equal(engine.metrics.driftMs, null, 'the old song must not report drift against the next song');
    assert.equal(engine.metrics.state, 'downloading', 'keep loading visible while the previous source is retained');
    assert.equal(engine.audio.playbackRate, 1, 'do not correct the previous song against the new timeline');
    finishNextDownload('blob:c'); await nextApply;
    engine.loader.load = async () => 'blob:c';
    connection.connected = false; engine.setConnected(false);
    at += 400; connection.onClock(); await flush();
    assert.equal(engine.audio.paused, true, 'do not fire an obsolete start after transport loss');
    assert.equal(engine.metrics.driftMs, null);
    connection.connected = true; engine.setConnected(true);
    await engine.apply(nextRoom);
    at += 150; connection.onClock(); await flush();
    assert.equal(engine.audio.paused, false, 'prepare a fresh start against the rejoined timeline');
  } finally {
    engine.dispose(); void preparing?.catch(() => {});
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key);
    }
  }
});
