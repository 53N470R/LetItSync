import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomConnection } from '../src/sync/network.js';

test('reconnecting accepts a restart checkpoint with a lower version and ignores obsolete sockets', t => {
  const saved = new Map(['WebSocket', 'location'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  class Socket {
    static OPEN = 1; static CONNECTING = 0; static instances: Socket[] = [];
    readyState = 1; onopen?: () => void; onmessage?: (event: any) => void; onclose?: (event: any) => void; onerror?: () => void;
    constructor(_url: string) { Socket.instances.push(this); }
    sent: any[] = []; send(raw: string) { this.sent.push(JSON.parse(raw)); } close() { this.readyState = 3; }
    message(type: string, version: number) { this.onmessage?.({ data: JSON.stringify({ type, listenerId: 'test', room: { timeline: { version } } }) }); }
  }
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Socket });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'https:', host: 'letitsync.example' } });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const connection = new RoomConnection({ code: 'TEST', token: 'A'.repeat(43), listenerId: 'test', name: 'test' });
  const versions: number[] = []; connection.onRoom = room => versions.push(room.timeline.version);
  try {
    connection.connect(); const first = Socket.instances[0]; first.message('joined', 40); first.message('state', 39);
    connection.connect(); const next = Socket.instances[1]; next.message('joined', 32); next.message('state', 33);
    first.message('state', 80); first.onclose?.({ code: 4001 });
    assert.deepEqual(versions, [40, 32, 33]); assert.equal(connection.connected, true);
    const before = next.sent.filter(message => message.type === 'ping').length;
    t.mock.timers.tick(100);
    assert.equal(next.sent.filter(message => message.type === 'ping').length, before + 1, 'measure ping every 100ms');
    let at = 1000; t.mock.method(performance, 'now', () => at);
    assert.equal(connection.pingMs, null);
    for (const rtt of [120, 500]) {
      (connection as any).ping(); const ping = next.sent.at(-1);
      const received = at; at += rtt;
      next.onmessage?.({ data: JSON.stringify({ type: 'pong', id: ping.id, sent: ping.sent, received, serverTime: received }) });
      assert.equal(connection.pingMs, rtt, 'show the latest RTT instead of the clock filter average');
      at += 1000;
    }
    next.onclose?.({ code: 4001 });
    assert.equal(connection.pingMs, null, 'disconnect clears stale ping');
  } finally {
    connection.dispose(); for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
});
