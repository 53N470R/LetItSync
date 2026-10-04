import test from 'node:test';
import assert from 'node:assert/strict';
import { Room, Rooms, send } from '../server/rooms.js';
import type { Storage, StoredRoom, StoredTrack } from '../server/storage.js';

function fixture() {
  let fail = false;
  const storage = { cloud: false, assertMemberCapacity() {}, save() { if (fail) throw new Error('private disk error'); } } as unknown as Storage;
  const data: StoredRoom = { code: 'SECURE', title: 'Security', tracks: [], members: [], updatedAt: 0,
    timeline: { status: 'idle', trackId: null, position: 0, anchorTime: 0, version: 0, pauseAt: null },
    shuffle: { enabled: false, history: [], cursor: -1, pool: [], played: [] } };
  return { room: new Room(data, storage), fail: () => { fail = true; } };
}
test('expired and cross-room tokens cannot authenticate or attach', () => {
  const a = fixture().room, b = fixture().room, session = a.member('listener');
  assert.ok(a.authenticate(session.token)); assert.equal(b.authenticate(session.token), undefined);
  a.stored.members[0].expiresAt = Date.now() - 1;
  assert.equal(a.authenticate(session.token), undefined);
  assert.throws(() => a.attach({} as any, session.token, 0, true), /expired/);
  const next = a.member('returning'); assert.ok(a.authenticate(next.token)); assert.equal(a.stored.members.length, 1);
});
test('upload persistence failure rolls back tracks and shuffle without broadcasting a broken library', () => {
  const { room, fail } = fixture(); let sent = 0;
  const session = room.member('listener');
  room.attach({ readyState: 1, bufferedAmount: 0, send() { sent++; }, close() {} } as any, session.token, 280, true);
  const track = { id: '12345678-1234-4234-8234-123456789abc', title: 'Song', artist: 'Test', album: '',
    duration: 1, bytes: 10, mime: 'audio/wav', uploadedBy: 'listener', artwork: null,
    filename: '12345678-1234-4234-8234-123456789abc.wav', artworkFilename: null } as StoredTrack;
  const previous = structuredClone(room.snapshot()); const sentBefore = sent; fail();
  assert.throws(() => room.addTracks([track]), /storage is unavailable/);
  assert.deepEqual(room.snapshot().tracks, previous.tracks); assert.deepEqual(room.snapshot().queue, previous.queue);
  assert.equal(sent, sentBefore); assert.equal(room.timeline.version, previous.timeline.version);
});
test('slow WebSocket consumers are dropped before snapshot serialization or send', () => {
  let terminated = 0, sent = 0;
  const ws = { readyState: 1, bufferedAmount: 512_000, terminate() { terminated++; }, send() { sent++; } };
  send(ws as any, { type: 'error', message: 'fixture', recoverable: true });
  assert.equal(terminated, 1); assert.equal(sent, 0);
});

test('failed single/bulk deletion restores library, queue and active timeline', () => {
  for (const bulk of [false, true]) {
    const { room, fail } = fixture();
    const track = { id: '12345678-1234-4234-8234-123456789abc', title: 'Song', artist: 'Test', album: '',
      duration: 1, bytes: 10, mime: 'audio/wav', uploadedBy: 'listener', artwork: null,
      filename: '12345678-1234-4234-8234-123456789abc.wav', artworkFilename: null } as StoredTrack;
    room.addTracks([track]); room.prepare(track.id, .3);
    const before = structuredClone(room.snapshot()); fail();
    assert.throws(() => bulk ? room.removeAllTracks() : room.removeTrack(track.id));
    assert.deepEqual(room.snapshot().tracks, before.tracks); assert.deepEqual(room.timeline, before.timeline);
    assert.deepEqual(room.shuffle.data.history, before.history); assert.equal(room.stored.pendingDeletes?.length || 0, 0);
  }
});
test('WebSocket send failures do not escape asynchronous socket callbacks', () => {
  let terminated = false;
  assert.doesNotThrow(() => send({ readyState: 1, bufferedAmount: 0, send() { throw new Error('closed during write'); }, terminate() { terminated = true; } } as any, { type: 'error', message: 'fixture', recoverable: true }));
  assert.equal(terminated, true);
});

test('failed membership persistence cannot consume a member or publish an empty new room', () => {
  const { room, fail } = fixture(); room.member('existing'); const before = structuredClone(room.stored); fail();
  assert.throws(() => room.member('failed'));
  assert.deepEqual(room.stored.members, before.members);
  const persisted: StoredRoom[] = [];
  const storage = { load: () => [], assertMemberCapacity() {}, save(data: StoredRoom) {
    if (data.members.length) throw new Error('disk unavailable'); persisted.push(data);
  } } as unknown as Storage;
  const rooms = new Rooms(storage); assert.throws(() => rooms.create('listener', 'FAILED', 'Test'));
  assert.equal(rooms.all.size, 0); assert.equal(persisted.length, 0);
});
test('diagnostic ready reports and repeated device settings cannot amplify broadcasts', () => {
  const { room } = fixture(); const session = room.member('listener'); let sent = 0;
  const device = room.attach({ readyState: 1, bufferedAmount: 0, send() { sent++; }, close() {} } as any, session.token, 280, true);
  const track = { id: '12345678-1234-4234-8234-123456789abc', title: 'Song', artist: 'Test', album: '',
    duration: 30, bytes: 44, mime: 'audio/wav', uploadedBy: 'listener', artwork: null,
    filename: '12345678-1234-4234-8234-123456789abc.wav', artworkFilename: null } as StoredTrack;
  room.addTracks([track]); room.prepare(track.id, 0); room.ready(device.id, room.timeline.version, track.id);
  const anchor = room.timeline.anchorTime, count = sent; device.ready = false;
  room.ready(device.id, room.timeline.version, track.id); room.updateDevice(device.id, true, 280);
  assert.equal(sent, count); assert.equal(room.timeline.anchorTime, anchor);
  assert.equal('readyVersion' in room.snapshot().listeners[0], false);
});
