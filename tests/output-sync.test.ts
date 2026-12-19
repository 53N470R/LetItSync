import test from 'node:test';
import assert from 'node:assert/strict';
import { Room } from '../server/rooms.js';
import { ShuffleQueue } from '../server/shuffle.js';
import { DriftController } from '../src/sync/controller.js';
import { ServerClock } from '../src/sync/clock.js';
import { audiblePosition } from '../shared/protocol.js';
import type { StoredRoom, Storage } from '../server/storage.js';

const delays = [0, 100, 280, 400, 500, 600, 700, 900];
for (const delay of delays) test(`legacy ${delay}ms device report cannot delay the room start`, () => {
  let saved: StoredRoom;
  const storage = { cloud: false, assertMemberCapacity() {}, save: (data: StoredRoom) => { saved = structuredClone(data); } } as unknown as Storage;
  const stored: StoredRoom = {
    code: 'TEST', title: 'Output test', members: [], updatedAt: 0,
    timeline: { trackId: null, status: 'idle', position: 0, anchorTime: 0, pauseAt: null, version: 0 },
    shuffle: { enabled: false, history: [], cursor: -1, played: [], pool: [] },
    tracks: ['a', 'b', 'c'].map(id => ({ id, title: id, artist: 'test', album: '', duration: 120,
      bytes: 1, mime: 'audio/wav', artwork: null, uploadedBy: 'test', filename: id, artworkFilename: null }))
  };
  const room = new Room(stored, storage);
  const socket = () => ({ readyState: 1, bufferedAmount: 0, send() {}, close() {} });
  const speaker = room.member('speaker'), delayed = room.member('delayed');
  room.attach(socket() as any, speaker.token, 0, true);
  room.attach(socket() as any, delayed.token, delay, true);
  const action = (kind: any, extra = {}) => room.action(kind, { type: 'action', action: kind, version: room.timeline.version, ...extra });
  action('play');
  const version = room.timeline.version;
  room.ready(speaker.listenerId, version, 'a');
  assert.equal(room.timeline.status, 'playing', 'first ready output starts the room');
  room.ready(delayed.listenerId, version - 1, 'a');
  assert.equal(room.timeline.status, 'playing', 'stale readiness must not change playback');
  room.ready(delayed.listenerId, version, 'a');
  assert.equal(room.timeline.status, 'playing');
  const anchor = room.timeline.anchorTime;
  assert.ok(room.snapshot().listeners.every(listener => listener.latencyMs === 0));
  action('mark-played', { trackId: 'b' });
  assert.deepEqual(room.snapshot().queue, ['c']);
  action('enqueue-played');
  assert.deepEqual(new Set(room.snapshot().queue), new Set(['b', 'c']));
  assert.equal(room.timeline.anchorTime, anchor, 'queue changes must not restart audio');
  assert.equal(room.timeline.version, version, 'queue changes must not seek audio');
  action('enqueue-all'); action('enqueue-all');
  assert.equal(room.snapshot().queue.length, 2, 'no duplicates or current song');
  action('mark-queue-played');
  assert.deepEqual(room.snapshot().queue, []);
  action('enqueue', { trackId: 'b' });
  const restored = new Room(structuredClone(saved!), storage);
  assert.deepEqual(restored.snapshot().queue, ['b'], 'requeue survives restart');
  room.timeline.anchorTime = performance.now() - 1000;
  action('pause');
  assert.equal(room.timeline.status, 'paused');
  assert.equal(room.timeline.pauseAt, null);
  assert.ok(room.timeline.position >= 1 && room.timeline.position < 1.1);
});

test('client scheduler aligns simulated media positions without queue-triggered restarts', async () => {
  // Only browser audio/device APIs are simulated; scheduling, loading and control are production code.
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  class AudioOutput extends EventTarget {
    paused = true; readyState = 4; seeking = false; playbackRate = 1;
    preload = ''; preservesPitch = true; muted = false; volume = 1; src = '';
    private position = 0; private changed = performance.now();
    starts: number[] = []; simulateSeek = false;
    get currentTime() { return this.position + (this.paused ? 0 : (performance.now() - this.changed) / 1000 * this.playbackRate); }
    set currentTime(value: number) { this.position = value; this.changed = performance.now(); if (this.simulateSeek) this.seeking = true; }
    setAttribute() {} removeAttribute() { this.src = ''; } load() {}
    async play() { this.changed = performance.now(); this.paused = false; this.starts.push(this.changed); this.dispatchEvent(new Event('playing')); }
    pause() { this.position = this.currentTime; this.changed = performance.now(); this.paused = true; }
  }
  install('Audio', AudioOutput);
  install('document', Object.assign(new EventTarget(), { hidden: false }));
  install('window', new EventTarget()); install('navigator', {});
  install('localStorage', { getItem: () => null, setItem() {} });
  install('fetch', async () => new Response(new Uint8Array([0]), { status: 200 }));
  const { PlaybackEngine } = await import('../src/sync/playback.js');
  const engines: InstanceType<typeof PlaybackEngine>[] = [];
  const sent: { type: string; rttMs?: number }[] = [];
  try {
    const fixture = {
      code: 'TEST', title: 'Scheduler', tracks: [{ id: 'a', title: 'Beat', artist: 'test', album: '', duration: 120,
        bytes: 1, mime: 'audio/wav', artwork: null, uploadedBy: 'test' }],
      listeners: [], shuffle: false, history: ['a'], historyIndex: 0, playedIds: ['a'], queue: [], nextTrackId: null,
      serverTime: performance.now(),
      timeline: { trackId: 'a', position: 0, status: 'playing' as const, version: 1, anchorTime: performance.now() + 1500, pauseAt: null as number | null }
    };
    for (const delay of [0, 100, 700]) {
      const connection = {
        session: { code: 'TEST', token: 'test', listenerId: String(delay), name: 'test' }, connected: true,
        clock: { ready: true, rtt: 0, offset: 0, now: () => performance.now(), localTime: (n: number) => n },
        send(message: { type: string; rttMs?: number }) { sent.push(message); }, device() {}, recover() {}, action() {}, onClock() {}
      };
      const engine = new PlaybackEngine(connection as any); engines.push(engine);
      engine.enabled = true;
      await engine.apply(fixture);
    }
    await new Promise(resolve => setTimeout(resolve, 1750));
    const positions = engines.map(engine => engine.audio.currentTime);
    console.log(`Simulated output spread: ${((Math.max(...positions) - Math.min(...positions)) * 1000).toFixed(2)}ms`);
    assert.ok(Math.max(...positions) - Math.min(...positions) < .03, `audible spread ${positions}`);
    for (const engine of engines) {
      const audio = engine.audio as unknown as AudioOutput;
      assert.equal(audio.paused, false); assert.equal(audio.starts.length, 1);
      const feedStartError = audio.starts[0] - fixture.timeline.anchorTime;
      assert.ok(Math.abs(feedStartError) < 30, `start error ${feedStartError}ms`);
      await engine.apply({ ...fixture, queue: ['b'] });
      assert.equal(audio.starts.length, 1, 'queue broadcast must not restart the output');
    }
    for (const engine of engines) {
      engine.connection.clock.ready = false;
      const audio = engine.audio as unknown as AudioOutput;
      audio.readyState = 0; audio.playbackRate = .995;
      const position = audio.currentTime;
      const applied = engine.apply({ ...fixture, timeline: { ...fixture.timeline, version: 2, status: 'paused', position: 17 } });
      assert.equal(audio.paused, true, 'pause must not wait for clock calibration or media loading');
      assert.equal(audio.playbackRate, 1);
      assert.ok(Math.abs(audio.currentTime - position) < .01, 'paused audio must not be synchronized by seeking');
      await applied;
      engine.connection.clock.ready = true; audio.readyState = 4;
    }
    fixture.timeline = { ...fixture.timeline, version: 3, position: 30, anchorTime: performance.now() + 1200, pauseAt: null };
    for (const engine of engines) await engine.apply(fixture);
    await new Promise(resolve => setTimeout(resolve, 1400));
    for (const engine of engines) {
      const audible = engine.audio.currentTime;
      const expected = 30 + (performance.now() - fixture.timeline.anchorTime) / 1000;
      assert.ok(Math.abs(audible - expected) < .03, 'shared seek preserves output alignment');
    }
    const late = new PlaybackEngine(engines[0].connection); engines.push(late);
    late.enabled = true; await late.apply(fixture);
    await new Promise(resolve => setTimeout(resolve, 180));
    const lateExpected = 30 + (performance.now() - fixture.timeline.anchorTime) / 1000;
    assert.ok(Math.abs(late.audio.currentTime - lateExpected) < .03, 'late media player catches up');
    const local = engines[0];
    local.pause(); assert.equal(local.audio.paused, true, 'the pause button stops locally before a server reply');
    const starting = local.apply({ ...fixture, timeline: { ...fixture.timeline, version: 4, anchorTime: performance.now() + 200 } });
    local.pause(); await starting;
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(local.audio.paused, true, 'pause cancels an in-flight scheduled start');
    // Ready means the target seek has completed, not just that a file was loaded.
    const audio = local.audio as unknown as AudioOutput;
    audio.simulateSeek = true;
    const before = sent.filter(message => message.type === 'ready').length;
    const preparing = local.apply({ ...fixture, timeline: { ...fixture.timeline, version: 5, status: 'preparing', position: 12 } });
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(audio.seeking, true);
    assert.equal(sent.filter(message => message.type === 'ready').length, before);
    audio.seeking = false; audio.dispatchEvent(new Event('seeked'));
    await preparing;
    const readiness = sent.filter(message => message.type === 'ready');
    assert.equal(readiness.length, before + 1);
    assert.equal(readiness.at(-1)!.rttMs, local.connection.clock.rtt);
    audio.simulateSeek = false;
    const fast = { ...fixture, timeline: { ...fixture.timeline, version: 6, position: 12, anchorTime: performance.now() + 800 } };
    await Promise.all(engines.map(engine => engine.apply(fast)));
    await new Promise(resolve => setTimeout(resolve, 850));
    const fastPositions = engines.map(engine => engine.audio.currentTime);
    const fastSpread = Math.max(...fastPositions) - Math.min(...fastPositions);
    assert.ok(engines.every(engine => !engine.audio.paused));
    assert.ok(fastSpread < .03, `100ms scheduling allowance preserves output alignment: ${fastPositions}`);
    console.log(`Simulated output spread with 100ms allowance: ${(fastSpread * 1000).toFixed(2)}ms`);
  } finally {
    for (const engine of engines) engine.dispose();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('clock filter rejects delayed network samples without shifting the shared clock', () => {
  const clock = new ServerClock();
  for (let i = 0; i < 5; i++) clock.record(1000 + i * 100, 1020 + i * 100, 1060 + i * 100, 1060 + i * 100);
  assert.equal(clock.ready, true); assert.equal(clock.offset, 50);
  clock.record(2000, 2800, 2450, 2450);
  assert.equal(clock.offset, 50); assert.equal(clock.localTime(3050), 3000);
});

test('normal output drift converges through rate changes without a hard seek', () => {
  for (const delay of delays) for (const initial of [-0.08, 0.08]) {
    const controller = new DriftController(); let media = initial + delay / 1000;
    for (let step = 1; step <= 1200; step++) {
      const expected = (step - 1) * .25;
      const result = controller.step(audiblePosition(media, delay, controller.rate) - expected, .25, step * 250);
      assert.equal(result.hard, false);
      assert.ok(result.rate >= .9775 && result.rate <= 1.0225);
      media += result.rate * .25;
    }
    assert.ok(Math.abs(audiblePosition(media, delay, controller.rate) - 300) < .012);
  }
});

test('historical track requeue is consumed exactly once after restart', () => {
  const queue = new ShuffleQueue(); queue.add(['a', 'b']); queue.next(['a', 'b']);
  queue.enqueue(['a']);
  const restored = new ShuffleQueue(structuredClone(queue.data));
  restored.select('a', ['a', 'b']);
  assert.deepEqual(restored.upcoming(['a', 'b']), ['b']);
});

for (const offsets of [[100, 100, 280], [100, 700, 1200]]) test(`controls, late readiness, disconnect and auto-next preserve authority for ${offsets.join('/')}ms outputs`, () => {
  const storage = { cloud: false, assertMemberCapacity() {}, save() {} } as unknown as Storage;
  const room = new Room({ code: 'SYNC', title: 'Controls', members: [], updatedAt: 0,
    timeline: { trackId: null, status: 'idle', position: 0, anchorTime: 0, version: 0, pauseAt: null },
    shuffle: { enabled: false, history: [], cursor: -1, pool: [], played: [] },
    tracks: ['a', 'b', 'c'].map(id => ({ id, title: id, artist: 'Test', album: '', bytes: 44, duration: 120, mime: 'audio/wav', artwork: null, artworkFilename: null, uploadedBy: 'Test', filename: id })) }, storage);
  const sessions = offsets.map(delay => room.member(String(delay)));
  const sockets = sessions.map(() => ({ readyState: 1, bufferedAmount: 0, send() {}, close() {}, terminate() {} }));
  sessions.forEach((session, i) => room.attach(sockets[i] as any, session.token, offsets[i], true));
  const action = (kind: any, extra = {}) => room.action(kind, { type: 'action', action: kind, version: room.timeline.version, ...extra });
  const ready = (i: number) => room.ready(sessions[i].listenerId, room.timeline.version, room.timeline.trackId!);
  action('play'); ready(1); ready(0); assert.equal(room.timeline.status, 'playing'); ready(2); assert.equal(room.timeline.status, 'playing');
  for (const position of [60, 5]) { action('seek', { position }); ready(2); assert.equal(room.timeline.status, 'playing'); ready(0); ready(1); assert.equal(room.timeline.position, position); assert.equal(room.timeline.status, 'playing'); }
  room.timeline.anchorTime = performance.now() - 1000; action('pause');
  assert.equal(room.timeline.pauseAt, null); assert.equal(room.timeline.status, 'paused');
  action('play'); ready(0); ready(1); room.detach(sessions[2].listenerId, sockets[2] as any); assert.equal(room.timeline.status, 'playing');
  const anchor = room.timeline.anchorTime, version = room.timeline.version;
  room.attach(sockets[2] as any, sessions[2].token, offsets[2], true); ready(2);
  assert.equal(room.timeline.anchorTime, anchor); assert.equal(room.timeline.version, version, 'reconnect must not reschedule the room');
  action('next'); assert.equal(room.timeline.trackId, 'b'); ready(2); ready(1); ready(0);
  action('previous'); assert.equal(room.timeline.trackId, 'a'); ready(0); ready(1); ready(2);
  const beforeShuffle = room.timeline.anchorTime; action('shuffle', { enabled: true }); assert.equal(room.timeline.anchorTime, beforeShuffle);
  room.timeline.anchorTime = performance.now() - 121_000; room.tick(); assert.equal(room.timeline.trackId, 'b'); assert.equal(room.timeline.status, 'preparing');
  ready(0); ready(1); ready(2); room.timeline.anchorTime = performance.now() - 121_000; room.tick();
  assert.equal(room.timeline.trackId, 'c');
  ready(0); ready(1); ready(2); room.timeline.anchorTime = performance.now() - 121_000; room.tick();
  assert.notEqual(room.timeline.trackId, 'c'); assert.equal(room.timeline.status, 'preparing', 'completed queue refills without changing its barrier protocol');
});
test('high and jittering RTT clocks keep a stable offset while rejected samples do not corrupt it', () => {
  const high = new ServerClock();
  for (const [i, rtt] of [500, 550, 520, 580, 510].entries()) { const sent = i * 1000; high.record(sent, sent + rtt, sent + rtt / 2 + 75, sent + rtt / 2 + 75); }
  assert.equal(high.ready, true); assert.equal(high.offset, 75);
  const jitter = new ServerClock();
  for (const [i, rtt] of [20, 28, 22, 900, 24, 1100, 21, 25].entries()) { const sent = i * 1500; jitter.record(sent, sent + rtt, sent + rtt / 2 + 45, sent + rtt / 2 + 45); }
  assert.equal(jitter.ready, true); assert.equal(jitter.offset, 45); assert.ok(jitter.rtt < 30);
});


test('clock acquisition discards asymmetric startup probes when a lower RTT arrives', () => {
  const clock = new ServerClock();
  clock.record(0, 240, 220, 220);
  clock.record(300, 540, 520, 520);
  clock.record(600, 620, 625, 625);
  assert.equal(clock.ready, false);
  clock.record(700, 720, 725, 725);
  clock.record(800, 820, 825, 825);
  assert.equal(clock.ready, true);
  assert.equal(clock.offset, 15);
});
