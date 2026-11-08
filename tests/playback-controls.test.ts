import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { Room } from '../server/rooms.js';
import { ShuffleQueue } from '../server/shuffle.js';
import type { Action } from '../shared/protocol.js';
import type { Storage, StoredRoom } from '../server/storage.js';

function fixture() {
  let saved: StoredRoom;
  const storage = { cloud: false, assertMemberCapacity() {}, save(data: StoredRoom) { saved = structuredClone(data); } } as unknown as Storage;
  const room = new Room({ code: 'TEST', title: 'Controls', members: [], updatedAt: 0,
    timeline: { version: 0, trackId: null, status: 'idle', position: 0, anchorTime: 0, pauseAt: null },
    shuffle: { enabled: false, history: [], cursor: -1, pool: [], played: [] },
    tracks: ['a', 'b', 'c', 'd'].map(id => ({ id, title: id, artist: '', album: '', bytes: 1, duration: 120,
      mime: 'audio/wav', artwork: null, artworkFilename: null, uploadedBy: 'Test', filename: id })) }, storage);
  const sessions = [room.member('A'), room.member('B')];
  const sockets = sessions.map(() => ({ readyState: 1, bufferedAmount: 0, send() {}, close() {} }));
  sessions.forEach((s, i) => room.attach(sockets[i] as any, s.token, i * 1200, true));
  const action = (action: Action) => room.action(action, { type: 'action', action, version: room.timeline.version });
  action('play');
  sessions.forEach(s => room.ready(s.listenerId, room.timeline.version, 'a'));
  room.timeline.anchorTime = performance.now() - 2000;
  return { room, sessions, sockets, action, saved: () => saved! };
}

test('an empty room pauses after 10 seconds and checkpoints its position', t => {
  let at = 5000; t.mock.method(performance, 'now', () => at);
  const { room, sessions, sockets, saved } = fixture();
  room.detach(sessions[0].listenerId, sockets[0] as any);
  at += 20_000; room.tick();
  assert.equal(room.timeline.status, 'playing', 'one remaining participant keeps playback running');
  room.detach(sessions[1].listenerId, sockets[1] as any);
  at += 9999; room.tick(); assert.equal(room.timeline.status, 'playing');
  at++; room.tick();
  assert.equal(room.timeline.status, 'paused'); assert.equal(room.timeline.pauseAt, null);
  assert.equal(room.timeline.position, 32); assert.equal(saved().timeline.position, 32);
  at += 5000; room.tick(); assert.equal(room.timeline.position, 32);
});

test('rejoining cancels the empty-room countdown and a later departure starts a new one', t => {
  let at = 5000; t.mock.method(performance, 'now', () => at);
  const { room, sessions, sockets } = fixture();
  sessions.forEach((s, i) => room.detach(s.listenerId, sockets[i] as any));
  at += 9000; room.attach(sockets[0] as any, sessions[0].token, 0, false);
  at += 2000; room.tick(); assert.equal(room.timeline.status, 'playing');
  room.detach(sessions[0].listenerId, sockets[0] as any);
  at += 9999; room.tick(); assert.equal(room.timeline.status, 'playing');
  at++; room.tick(); assert.equal(room.timeline.status, 'paused');
});

test('rejoining after the empty deadline receives a paused room even before the next tick', t => {
  let at = 5000; t.mock.method(performance, 'now', () => at);
  const { room, sessions, sockets } = fixture();
  sessions.forEach((s, i) => room.detach(s.listenerId, sockets[i] as any));
  at += 10_001; room.attach(sockets[0] as any, sessions[0].token, 0, true);
  assert.equal(room.timeline.status, 'paused');
});

test('pause is immediate regardless of device delay and cancels preparation', t => {
  let at = 5000; t.mock.method(performance, 'now', () => at);
  const { room, action } = fixture();
  const version = room.timeline.version;
  action('pause');
  assert.equal(room.timeline.status, 'paused'); assert.equal(room.timeline.position, 2);
  assert.equal(room.timeline.pauseAt, null); assert.equal(room.timeline.version, version + 1);
  action('play'); assert.equal(room.timeline.status, 'preparing');
  action('pause'); assert.equal(room.timeline.status, 'paused'); assert.equal(room.barrier, null);
  at += 20_000; room.tick(); assert.equal(room.timeline.status, 'paused');
});

test('shuffle keeps actual previous/next history across repeated back and forward navigation', () => {
  const ids = ['a', 'b', 'c', 'd']; const queue = new ShuffleQueue();
  queue.add(ids); queue.toggle(true, ids);
  const order = [queue.next(ids), queue.next(ids), queue.next(ids)];
  queue.toggle(false, ids); queue.toggle(true, ids);
  assert.equal(queue.previous(), order[1]);
  assert.equal(queue.peek(ids), order[2], 'next preview follows history');
  assert.equal(queue.upcoming(ids)[0], order[2]);
  assert.equal(queue.previous(), order[0]);
  assert.equal(queue.next(ids), order[1]); assert.equal(queue.next(ids), order[2]);
  assert.equal(queue.previous(), order[1]); assert.equal(queue.next(ids), order[2]);
  assert.deepEqual(queue.data.history, order, 'navigation must not destroy or duplicate history');
  const restored = new ShuffleQueue(structuredClone(queue.data));
  assert.equal(restored.previous(), order[1]); assert.equal(restored.next(ids), order[2]);
});

for (const action of ['remove', 'mark', 'enqueue']) test(`queue ${action} still works after navigating backwards`, () => {
  const ids = ['a', 'b', 'c', 'd']; const queue = new ShuffleQueue(); queue.add(ids);
  queue.next(ids); queue.next(ids); queue.next(ids); queue.previous();
  if (action === 'remove') queue.removeFromQueue('c', ids);
  if (action === 'mark') queue.markPlayed(['c']);
  if (action === 'enqueue') queue.enqueue(['c']);
  assert.deepEqual(queue.upcoming(ids), action === 'enqueue' ? ['d', 'c'] : ['d']);
  assert.equal(queue.previous(), 'a', 'editing upcoming songs preserves earlier history');
});

test('one ready listener starts without the fixed three-second delay', t => {
  let at = 5000; t.mock.method(performance, 'now', () => at);
  const { room, sessions, sockets, action } = fixture();
  room.detach(sessions[1].listenerId, sockets[1] as any);
  action('pause'); action('play');
  assert.equal(room.timeline.status, 'preparing');
  room.ready(sessions[0].listenerId, room.timeline.version, 'a', 2);
  assert.equal(room.timeline.status, 'playing');
  assert.equal(room.timeline.anchorTime - at, 100);
});

test('first ready listener starts without waiting for slow listeners or their output delay', t => {
  let at = 5000; t.mock.method(performance, 'now', () => at);
  const { room, sessions, action } = fixture();
  action('pause'); action('play');
  room.ready(sessions[0].listenerId, room.timeline.version, 'a', 20);
  assert.equal(room.timeline.status, 'playing');
  assert.equal(room.timeline.anchorTime - at, 100, 'unready Bluetooth listeners must not add start delay');
  const anchor = room.timeline.anchorTime;
  at += 13_000; room.tick();
  assert.equal(room.timeline.status, 'playing');
  room.ready(sessions[1].listenerId, room.timeline.version, 'a', 180);
  assert.equal(room.timeline.status, 'playing');
  assert.equal(room.timeline.anchorTime, anchor, 'late readiness must not restart existing listeners');
});

test('new listeners do not block an already ready listener', t => {
  t.mock.method(performance, 'now', () => 5000);
  const { room, sessions, action } = fixture();
  action('pause'); action('play');
  const joined = room.member('C');
  room.attach({ readyState: 1, bufferedAmount: 0, send() {}, close() {} } as any, joined.token, 0, true);
  sessions.forEach(s => room.ready(s.listenerId, room.timeline.version, 'a', 1));
  assert.equal(room.timeline.status, 'playing');
  room.ready(joined.listenerId, room.timeline.version, 'a', 1);
  assert.equal(room.timeline.status, 'playing');
});

test('enabling audio on another device does not block the first ready listener', () => {
  const { room, sessions, action } = fixture();
  room.updateDevice(sessions[1].listenerId, false, 1200);
  action('pause'); action('play');
  room.updateDevice(sessions[1].listenerId, true, 1200);
  room.ready(sessions[0].listenerId, room.timeline.version, 'a', 1);
  assert.equal(room.timeline.status, 'playing');
  room.ready(sessions[1].listenerId, room.timeline.version, 'a', 1);
  assert.equal(room.timeline.status, 'playing');
});
