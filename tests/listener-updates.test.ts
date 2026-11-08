import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { Room } from '../server/rooms.js';
import { RoomConnection } from '../src/sync/network.js';
import type { Storage } from '../server/storage.js';

test('live listener updates contain fresh peer ping and drift without broadcasting tracks or private state', t => {
  let at = 1000; t.mock.method(performance, 'now', () => at);
  const room = new Room({ code: 'LIVE', title: 'Live', tracks: [], members: [], updatedAt: 0,
    timeline: { version: 0, status: 'idle', trackId: null, position: 0, anchorTime: 0, pauseAt: null },
    shuffle: { enabled: false, history: [], cursor: -1, pool: [], played: [] } },
    { cloud: false, assertMemberCapacity() {}, save() {} } as unknown as Storage);
  const messages: any[][] = [[], []];
  const sessions = messages.map((out, i) => {
    const session = room.member(`Listener ${i}`);
    room.attach({ readyState: 1, bufferedAmount: 0, send(raw: string) { out.push(JSON.parse(raw)); }, close() {} } as any, session.token, 0, true);
    return session;
  });
  const a = room.devices.get(sessions[0].listenerId) as any;
  const b = room.devices.get(sessions[1].listenerId) as any;
  Object.assign(a, { watchListeners: true, pingMs: 42, pingAt: at, reportAt: at, driftMs: 2, syncState: 'synced' });
  Object.assign(b, { watchListeners: false, pingMs: 125, pingAt: at, reportAt: at, driftMs: -7, syncState: 'minor correction', autoDelayMs: 80 });
  messages.forEach(out => out.splice(0));
  const timeline = structuredClone(room.timeline);
  (room as any).broadcastDiagnostics();
  assert.equal(messages[0].length, 1); assert.equal(messages[1].length, 0);
  const update = messages[0][0];
  assert.equal(update.type, 'listeners');
  assert.deepEqual(update.listeners.map((d: any) => d.pingMs), [42, 125]);
  assert.equal(update.listeners[1].driftMs, -7);
  assert.equal(update.listeners[1].autoDelayMs, 80, 'learned compensation must not replace the measured drift');
  assert.deepEqual(Object.keys(update).sort(), ['listeners', 'type', 'version']);
  for (const d of update.listeners) assert.deepEqual(Object.keys(d).sort(), ['autoDelayMs', 'driftMs', 'id', 'latencyMs', 'pingMs', 'ready', 'syncState']);
  assert.deepEqual(room.timeline, timeline, 'telemetry must not reschedule playback');
  at += 2100; (room as any).broadcastDiagnostics();
  assert.equal(messages[0].at(-1).listeners[1].pingMs, null, 'stale reports must not show a live ping');
  assert.equal(messages[0].at(-1).listeners[1].driftMs, null);
  b.pingAt = at; b.pingMs = 135; room.broadcastDiagnostics();
  assert.equal(messages[0].at(-1).listeners[1].pingMs, 135, 'transport timing stays live when page reports stop');
  assert.equal(messages[0].at(-1).listeners[1].driftMs, null, 'fresh ping must not disguise stale audio telemetry');
  a.watchListeners = false; const count = messages[0].length;
  (room as any).broadcastDiagnostics(); assert.equal(messages[0].length, count);
  assert.equal('watchListeners' in room.snapshot().listeners[0], false);
  assert.equal('reportAt' in room.snapshot().listeners[0], false);
});

test('listener telemetry refreshes the list without applying another playback snapshot', t => {
  let at = 1000; t.mock.method(performance, 'now', () => at);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  const location = Object.getOwnPropertyDescriptor(globalThis, 'location');
  class Socket {
    static OPEN = 1; static instance: Socket; readyState = 1; sent: any[] = [];
    onmessage?: (event: any) => void;
    constructor() { Socket.instance = this; }
    send(raw: string) { this.sent.push(JSON.parse(raw)); } close() {}
    message(data: any) { this.onmessage?.({ data: JSON.stringify(data) }); }
  }
  Object.defineProperty(globalThis, 'WebSocket', { value: Socket, configurable: true });
  Object.defineProperty(globalThis, 'location', { value: { protocol: 'http:', host: 'localhost:3001' }, configurable: true });
  const connection = new RoomConnection({ code: 'LIVE', token: 'test', name: 'test', listenerId: 'a' });
  let playbackUpdates = 0, listenerUpdates = 0;
  connection.onRoom = () => playbackUpdates++;
  (connection as any).onListeners = () => listenerUpdates++;
  try {
    connection.connect();
    assert.equal(connection.send({ type: 'report', ready: false, driftMs: null, state: 'waiting' }), false,
      '100ms reports must not race the authenticated join');
    connection.connected = true;
    const room = { timeline: { version: 4 }, listeners: [{ id: 'a', pingMs: null }, { id: 'b', pingMs: null }] };
    Socket.instance.message({ type: 'state', room });
    const beforeAutomaticDelay = Socket.instance.sent.length;
    connection.device(true, 280, false);
    assert.equal(Socket.instance.sent.length, beforeAutomaticDelay, 'automatic timing updates must not send full device-change commands');
    (connection as any).setListenerUpdates(true);
    connection.send({ type: 'report', ready: true, driftMs: 1, state: 'synced' });
    assert.equal(Socket.instance.sent.at(-1).watchListeners, true);
    assert.equal(Socket.instance.sent.at(-1).latencyMs, 280, 'the next compact report must carry the current output delay');
    (connection as any).ping(); const ping = Socket.instance.sent.at(-1);
    at += 15; Socket.instance.message({ type: 'pong', id: ping.id, sent: ping.sent, received: 1000, serverTime: 1000 });
    connection.send({ type: 'report', ready: true, driftMs: 1, state: 'synced' });
    assert.equal(Socket.instance.sent.at(-1).pingMs, 15);
    at += 2100; connection.send({ type: 'report', ready: true, driftMs: 1, state: 'synced' });
    assert.equal(Socket.instance.sent.at(-1).pingMs, null, 'old local pings must not be sent as fresh readings');
    Socket.instance.message({ type: 'listeners', version: 4, listeners: [{ id: 'b', pingMs: 92, driftMs: -3, syncState: 'synced', ready: true }] });
    assert.equal(connection.room!.listeners[1].pingMs, 92);
    assert.equal(playbackUpdates, 1); assert.equal(listenerUpdates, 1);
    Socket.instance.message({ type: 'listeners', version: 3, listeners: [{ id: 'b', pingMs: 1 }] });
    assert.equal(connection.room!.listeners[1].pingMs, 92, 'obsolete telemetry cannot replace the current list');
    connection.setListenerUpdates(false);
    Socket.instance.message({ type: 'listeners', version: 4, listeners: [{ id: 'b', pingMs: 1 }] });
    assert.equal(listenerUpdates, 1, 'closed lists must not receive UI updates');
  } finally {
    connection.dispose();
    if (original) Object.defineProperty(globalThis, 'WebSocket', original); else Reflect.deleteProperty(globalThis, 'WebSocket');
    if (location) Object.defineProperty(globalThis, 'location', location); else Reflect.deleteProperty(globalThis, 'location');
  }
});
