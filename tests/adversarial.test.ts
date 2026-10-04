import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

async function launch() {
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const root = await mkdtemp(join(tmpdir(), 'letitsync-adversarial-'));
  const url = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env,
    NODE_ENV: 'development', STORAGE_BACKEND: 'local', DATA_DIR: root, APP_ORIGIN: url,
    PUBLIC_URL: '', PORT: String(port), TRUST_PROXY: '127.0.0.1/32,::1/128' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', data => { logs += data; }); child.stderr.on('data', data => { logs += data; });
  const request = (path: string, options: RequestInit = {}) => fetch(url + path, options);
  const post = (path: string, ip = '192.0.2.1') => request(path, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify({ name: 'Guest', code: 'AUDIT' }) });
  const stop = async () => {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; }
    await rm(root, { recursive: true, force: true });
  };
  try {
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error(logs);
      try { if ((await request('/readyz')).ok) return { request, post, stop, root, url }; } catch {}
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Adversarial fixture did not start: ' + logs);
  } catch (error) { await stop(); throw error; }
}

test('invitation limits cover Express capitalization and trailing-slash aliases', { timeout: 15_000 }, async () => {
  const server = await launch();
  try {
    assert.equal((await server.post('/api/rooms')).status, 201);
    for (let i = 0; i < 19; i++) assert.equal((await server.post('/api/rooms/MISSING/join')).status, 404);
    const paths = ['/api/rooms', '/api/rooms/', '/API/ROOMS', '/api/rooms/AUDIT/join',
      '/api/rooms/AUDIT/JOIN', '/API/ROOMS/AUDIT/JOIN/', '/api/rooms/AUDIT/join/'];
    const statuses = await Promise.all(paths.map(async path => [path, (await server.post(path)).status]));
    assert.deepEqual(statuses, paths.map(path => [path, 429]));
    assert.equal((await server.request('/healthz')).status, 200);
  } finally { await server.stop(); }
});

test('malformed WebSocket controls and foreign track IDs cannot mutate either room', { timeout: 15_000 }, async () => {
  const server = await launch(); let socket: WebSocket | undefined;
  try {
    const a = await (await server.post('/api/rooms')).json() as { code: string; token: string };
    const created = await server.request('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Other', code: 'OTHER' }) });
    assert.equal(created.status, 201); const b = await created.json() as { code: string; token: string };
    const wav = Buffer.alloc(16044); wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16000, 40);
    const body = new FormData(); body.append('audio', new Blob([wav], { type: 'audio/wav' }), 'other.wav');
    assert.equal((await server.request('/api/rooms/OTHER/tracks', { method: 'POST', headers: { Authorization: `Bearer ${b.token}` }, body })).status, 201);
    const auth = { headers: { Authorization: `Bearer ${a.token}` } };
    const before = await (await server.request('/api/rooms/AUDIT', auth)).json() as any;
    const other = await (await server.request('/api/rooms/OTHER', { headers: { Authorization: `Bearer ${b.token}` } })).json() as any;
    const foreign = other.tracks[0].id;
    for (const path of [`/API/ROOMS/OTHER`, `/API/ROOMS/OTHER/audio/${foreign}`, `/MEDIA/OTHER/artwork/${foreign}`]) {
      assert.equal((await server.request(path, auth)).status, 401);
    }
    socket = new WebSocket(server.url.replace('http', 'ws') + '/ws', { origin: server.url });
    await once(socket, 'open');
    const receive = (type: string) => new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => { socket!.off('message', listener); reject(new Error(`Missing ${type} response`)); }, 1500);
      const listener = (data: WebSocket.RawData) => { const message = JSON.parse(String(data)); if (message.type === type) { clearTimeout(timer); socket!.off('message', listener); resolve(message); } };
      socket!.on('message', listener);
    });
    const joined = receive('joined'); socket.send(JSON.stringify({ type: 'join', code: a.code, token: a.token, active: true, latencyMs: 280 }));
    assert.equal((await joined).listenerId.length, 36);
    const hostile = [
      { type: 'device', active: true, latencyMs: -1 }, { type: 'device', active: 'yes', latencyMs: 280 },
      { type: 'action', action: 'seek', version: before.timeline.version, position: 1e300 },
      { type: 'action', action: 'shuffle', version: before.timeline.version, enabled: {} },
      { type: 'get-state', constructor: { polluted: true } },
      ...['select', 'enqueue', 'mark-played', 'remove-queue'].map(action => ({ type: 'action', action, version: before.timeline.version, trackId: foreign }))
    ];
    for (const message of hostile) {
      const rejected = receive('error'); socket.send(JSON.stringify(message));
      assert.equal((await rejected).recoverable, true);
    }
    const pong = receive('pong'); socket.send(JSON.stringify({ type: 'ping', id: 1, sent: 1 })); assert.equal((await pong).id, 1);
    const after = await (await server.request('/api/rooms/AUDIT', auth)).json() as any;
    assert.deepEqual(after.timeline, before.timeline); assert.deepEqual(after.tracks, before.tracks); assert.deepEqual(after.queue, before.queue);
    const stillOther = await (await server.request('/api/rooms/OTHER', { headers: { Authorization: `Bearer ${b.token}` } })).json() as any;
    assert.deepEqual(stillOther.tracks, other.tracks);
  } finally { socket?.terminate(); await server.stop(); }
});

test('forged container sizes are rejected over HTTP without keeping files or blocking the next upload', { timeout: 15_000 }, async () => {
  const server = await launch();
  try {
    const session = await (await server.post('/api/rooms')).json() as { token: string };
    const upload = (bytes: Buffer, filename: string, mime: string) => {
      const body = new FormData(); body.append('audio', new Blob([bytes], { type: mime }), filename);
      return server.request('/api/rooms/AUDIT/tracks', { method: 'POST', headers: { Authorization: `Bearer ${session.token}` }, body });
    };
    const wav = Buffer.alloc(20); wav.write('RIFF'); wav.writeUInt32LE(12, 4); wav.write('WAVECSET', 8); wav.writeUInt32LE(1_073_741_824, 16);
    const aiff = Buffer.alloc(20); aiff.write('FORM'); aiff.writeUInt32BE(12, 4); aiff.write('AIFFNAME', 8); aiff.writeUInt32BE(1_073_741_824, 16);
    assert.equal((await upload(wav, 'forged.wav', 'audio/wav')).status, 400);
    assert.equal((await upload(aiff, 'forged.aiff', 'audio/aiff')).status, 400);
    assert.deepEqual(await readdir(join(server.root, 'audio')), []);
    const valid = Buffer.alloc(16044); valid.write('RIFF'); valid.writeUInt32LE(valid.length - 8, 4); valid.write('WAVEfmt ', 8);
    valid.writeUInt32LE(16, 16); valid.writeUInt16LE(1, 20); valid.writeUInt16LE(1, 22); valid.writeUInt32LE(8000, 24);
    valid.writeUInt32LE(16000, 28); valid.writeUInt16LE(2, 32); valid.writeUInt16LE(16, 34); valid.write('data', 36); valid.writeUInt32LE(16000, 40);
    assert.equal((await upload(valid, 'valid.wav', 'audio/wav')).status, 201);
    assert.equal((await readdir(join(server.root, 'audio'))).length, 1);
    assert.equal((await server.request('/readyz')).status, 200);
  } finally { await server.stop(); }
});

test('private route aliases and failures always prohibit response caching', { timeout: 15_000 }, async () => {
  const server = await launch();
  try {
    const response = await server.post('/API/ROOMS/');
    assert.equal(response.status, 201);
    const session = await response.json() as { token: string };
    const paths = ['/API/ROOMS/AUDIT', '/Api/Rooms/AUDIT/', '/API/missing', '/MEDIA/AUDIT/artwork/missing'];
    const cacheHeaders = await Promise.all(paths.map(async path => {
      const response = await server.request(path, { headers: { Authorization: `Bearer ${session.token}` } });
      return [path, response.headers.get('cache-control'), response.headers.get('x-robots-tag')];
    }));
    assert.deepEqual(cacheHeaders, paths.map(path => [path, 'no-store', 'noindex, nofollow, noarchive']));
    assert.equal(response.headers.get('cache-control'), 'no-store', 'session token response must never be cached');
  } finally { await server.stop(); }
});

test('route aliases cannot bypass the shared invitation budget across trusted client addresses', { timeout: 20_000 }, async () => {
  const server = await launch();
  try {
    for (let ip = 1; ip <= 20; ip++) {
      for (let i = 0; i < 20; i++) assert.equal((await server.post('/api/rooms/MISSING/join', `192.0.2.${ip}`)).status, 404);
    }
    const paths = ['/api/rooms/MISSING/join', '/api/rooms/MISSING/JOIN/', '/API/ROOMS/'];
    const statuses = await Promise.all(paths.map(async path => [path, (await server.post(path, '192.0.2.21')).status]));
    assert.deepEqual(statuses, paths.map(path => [path, 429]));
  } finally { await server.stop(); }
});
