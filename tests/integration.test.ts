import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import WebSocket from 'ws';

test('real HTTP/WS server isolates rooms and handles hostile requests/uploads', { timeout: 30_000 }, async () => {
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port; await new Promise<void>(resolve => probe.close(() => resolve()));
  const root = await mkdtemp(join(tmpdir(), 'letitsync-test-')); const url = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, NODE_ENV: 'development', STORAGE_BACKEND: 'local', DATA_DIR: join(root,'.private-data'),
    PUBLIC_URL: url, PORT: String(port), TRUST_PROXY: '', MAX_LIBRARY_MB: '10', MAX_UPLOAD_MB: '1', MAX_UPLOAD_BATCH_MB: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const sockets: WebSocket[] = []; let logs = '';
  child.stdout.on('data', data => { logs += String(data); }); child.stderr.on('data', data => { logs += String(data); });
  const request = (path: string, options: RequestInit = {}) => fetch(url + path, options);
  const json = (body: object, token?: string): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  async function socket(session: any, origin = url, autoPong = true): Promise<WebSocket> {
    const ws = new WebSocket(url.replace('http', 'ws') + '/ws', { origin, autoPong }); sockets.push(ws);
    await once(ws, 'open');
    const joined = once(ws, 'message'); ws.send(JSON.stringify({ type: 'join', code: session.code, token: session.token, latencyMs: 280, active: true }));
    assert.equal(JSON.parse(String((await joined)[0])).type, 'joined'); return ws;
  }
  try {
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error(logs);
      try { if ((await request('/healthz')).ok) break; } catch {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const a = await (await request('/api/rooms', json({ name: 'A', code: 'ROOMA' }))).json() as any;
    const b = await (await request('/api/rooms', json({ name: 'B', code: 'ROOMB' }))).json() as any;
    assert.ok(a.token); assert.ok(b.token);
    const authA = { Authorization: `Bearer ${a.token}` };
    for (const value of ['Basic ' + a.token, 'Bearer Bearer ' + a.token, 'Bearer short', 'Bearer ' + 'X'.repeat(1000)]) {
      assert.equal((await request(`/api/rooms/${a.code}`, { headers: { Authorization: value } })).status, 401);
    }
    const enormousHeader = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(url + `/api/rooms/${a.code}`, { headers: { Authorization: 'Bearer ' + 'X'.repeat(20_000) } }, response => { response.resume(); resolve(response.statusCode!); });
      req.on('error', reject); req.end();
    }); assert.equal(enormousHeader, 431);
    for (const path of [`/api/rooms/${b.code}`, `/api/rooms/${b.code}/audio/12345678-1234-4234-8234-123456789abc`, `/media/${b.code}/artwork/12345678-1234-4234-8234-123456789abc`]) {
      assert.equal((await request(path, { headers: authA })).status, 401);
    }
    assert.equal((await request(`/api/rooms/${b.code}/tracks`, { ...json({ confirmation: 'delete-all', trackIds: [] }, a.token), method: 'DELETE' })).status, 401);
    assert.equal((await request(`/api/rooms/${b.code}/tracks/12345678-1234-4234-8234-123456789abc`, { method: 'DELETE', headers: authA })).status, 401);
    assert.equal((await request(`/api/rooms/${b.code}/tracks`, { method: 'POST', headers: authA })).status, 401);
    assert.equal((await request('/api/rooms', { ...json({ name: 'attack' }), headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' } })).status, 403);
    const spoofedHost = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(url + '/', { headers: { Host: 'evil.example' } }, response => { response.resume(); resolve(response.statusCode!); });
      req.on('error', reject); req.end();
    });
    assert.equal(spoofedHost, 403);
    assert.equal((await request('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[' })).status, 400);
    const huge = await request('/api/rooms', json({ name: 'x'.repeat(40_000) })); assert.equal(huge.status, 413);
    assert.ok(!(await huge.text()).includes('SyntaxError'));
    const wav = Buffer.alloc(16044); wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16000, 40);
    const form = new FormData(); form.append('audio', new Blob([wav], { type: 'audio/wav' }), '../../beat.wav');
    const uploaded = await request(`/api/rooms/${a.code}/tracks`, { method: 'POST', headers: authA, body: form });
    assert.equal(uploaded.status, 201, await uploaded.text());
    const state = await (await request(`/api/rooms/${a.code}`, { headers: authA })).json() as any;
    const id = state.tracks[0].id; assert.match(id, /^[a-f0-9-]{36}$/);
    const range = await request(`/api/rooms/${a.code}/audio/${id}`, { headers: { ...authA, Range: 'bytes=0-43' } });
    assert.equal(range.status, 206); assert.equal((await range.arrayBuffer()).byteLength, 44);
    assert.equal(range.headers.get('cache-control'), 'no-store');
    assert.match(range.headers.get('content-type')!, /audio\/wav/);
    const tail = await request(`/api/rooms/${a.code}/audio/${id}`, { headers: { ...authA, Range: 'bytes=-16' } });
    assert.equal(tail.status, 206); assert.equal((await tail.arrayBuffer()).byteLength, 16);
    for (const invalid of ['bytes=999999-', 'bytes=5-2', 'bytes=0-1,3-4', 'bytes=--']) {
      const badRange = await request(`/api/rooms/${a.code}/audio/${id}`, { headers: { ...authA, Range: invalid } });
      assert.equal(badRange.status, 416); assert.match(badRange.headers.get('content-range')!, /^bytes \*\//);
    }
    const malformed = new FormData(); malformed.append('audio', new Blob(['<svg onload=alert(1)>'], { type: 'audio/mpeg' }), 'fake.mp3');
    assert.equal((await request(`/api/rooms/${a.code}/tracks`, { method: 'POST', headers: authA, body: malformed })).status, 400);
    assert.equal((await readdir(join(root, '.private-data', 'audio'))).length, 1, 'rejected audio must be cleaned');
    const tooLarge = new FormData(); tooLarge.append('audio', new Blob([Buffer.alloc(1_048_577)], { type: 'audio/wav' }), 'large.wav');
    assert.equal((await request(`/api/rooms/${a.code}/tracks`, { method: 'POST', headers: authA, body: tooLarge })).status, 413);
    assert.equal((await readdir(join(root, '.private-data', 'audio'))).length, 1);
    const partial = httpRequest(url + `/api/rooms/${a.code}/tracks`, { method: 'POST', headers: { ...authA, 'Content-Type': 'multipart/form-data; boundary=cancel-test' } });
    partial.on('error', () => {});
    partial.write('--cancel-test\r\nContent-Disposition: form-data; name="audio"; filename="partial.wav"\r\nContent-Type: audio/wav\r\n\r\n'); partial.write(wav.subarray(0, 1000));
    for (let i = 0; i < 100 && (await readdir(join(root, '.private-data', 'audio'))).length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await request(`/api/rooms/${a.code}/tracks/${id}`, { method: 'DELETE', headers: authA })).status, 409, 'do not race deletion with upload');
    assert.equal((await request(`/api/rooms/${a.code}/tracks`, { method: 'POST', headers: authA, body: form })).status, 429, 'one upload per room');
    assert.equal((await request(`/api/rooms/${b.code}/tracks`, { method: 'POST', headers: { Authorization: `Bearer ${b.token}` }, body: form })).status, 429, 'one processing upload per IP across rooms');
    partial.destroy();
    for (let i = 0; i < 30; i++) { if ((await readdir(join(root, '.private-data', 'audio'))).length === 1) break; await new Promise(resolve => setTimeout(resolve, 50)); }
    assert.equal((await readdir(join(root, '.private-data', 'audio'))).length, 1, 'aborted multipart must leave no partial file');
    assert.equal((await request(`/api/rooms/${a.code}/tracks`, { method: 'POST', headers: authA, body: form })).status, 201, 'upload capacity released after abort');
    const ws = await socket(a);
    const peerSession = await (await request(`/api/rooms/${a.code}/join`, json({ name: 'Legacy peer' }))).json() as any;
    const peer = await socket(peerSession);
    let probeCount = 0; const diagnostics: any[] = [];
    peer.on('ping', () => probeCount++);
    ws.on('message', raw => { const message = JSON.parse(String(raw)); if (message.type === 'listeners') diagnostics.push(message); });
    const liveRoom = await (await request(`/api/rooms/${a.code}`, { headers: authA })).json() as any;
    ws.send(JSON.stringify({ type: 'report', version: liveRoom.timeline.version, driftMs: null, state: 'waiting', ready: false, watchListeners: true, pingMs: 9999 }));
    // The peer sends no application ping/report: browser-native pongs must still refresh its ping.
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.ok(probeCount >= 8 && probeCount <= 16, `expected 100ms server probes, received ${probeCount}`);
    const peerTelemetry = diagnostics.at(-1)?.listeners.find((d: any) => d.id === peerSession.listenerId);
    const ownTelemetry = diagnostics.at(-1)?.listeners.find((d: any) => d.id === a.listenerId);
    assert.ok(typeof peerTelemetry?.pingMs === 'number' && peerTelemetry.pingMs < 1000, 'peer ping must not require an application report');
    assert.ok(typeof ownTelemetry?.pingMs === 'number' && ownTelemetry.pingMs < 1000, 'server timing must replace a client-supplied ping');
    assert.equal(peerTelemetry.driftMs, null, 'transport ping must not invent an audible drift reading');
    let stateBroadcasts = 0;
    const countStates = (raw: WebSocket.RawData) => { if (JSON.parse(String(raw)).type === 'state') stateBroadcasts++; };
    ws.on('message', countStates);
    const automaticTiming = new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => { ws.off('message', onTiming); reject(new Error('No compact output timing update')); }, 1500);
      const onTiming = (raw: WebSocket.RawData) => {
        const message = JSON.parse(String(raw));
        const listener = message.type === 'listeners' && message.listeners.find((d: any) => d.id === a.listenerId);
        if (listener?.latencyMs === 0 && listener.autoDelayMs === 0 && listener.driftMs === 37) { clearTimeout(timeout); ws.off('message', onTiming); resolve(listener); }
      };
      ws.on('message', onTiming);
    });
    ws.send(JSON.stringify({ type: 'report', version: liveRoom.timeline.version, ready: false, driftMs: 37, state: 'waiting', watchListeners: true, latencyMs: 700, autoDelayMs: 80 }));
    assert.equal((await automaticTiming).latencyMs, 0, "legacy reports cannot re-enable compensation");
    assert.equal(stateBroadcasts, 0, '100ms output reports must not broadcast full room snapshots');
    ws.off('message', countStates);
    const delayed = await socket(b, url, false), delayedPongs: Buffer[] = [];
    delayed.on('ping', data => delayedPongs.push(data));
    await new Promise(resolve => setTimeout(resolve, 2700));
    assert.ok(delayedPongs.length > 20, 'collect a real delayed burst of issued probes');
    for (const data of delayedPongs) delayed.pong(data);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(delayed.readyState, WebSocket.OPEN, 'legitimate delayed pongs must not disconnect a background listener');
    const unsolicitedClosed = once(delayed, 'close');
    for (let i = 0; i < 25; i++) delayed.pong(Buffer.alloc(0));
    await unsolicitedClosed;
    const failure = new WebSocket(url.replace('http', 'ws') + '/ws', { origin: 'https://evil.example' }); sockets.push(failure);
    failure.on('error', () => {}); await new Promise(resolve => failure.once('close', resolve));
    ws.send('null');
    const pong = new Promise<any>((resolve, reject) => { const timer = setTimeout(() => reject(new Error('No pong after malformed input')), 1000); ws.on('message', data => { const value = JSON.parse(String(data)); if (value.type === 'pong') { clearTimeout(timer); resolve(value); } }); });
    ws.send(JSON.stringify({ type: 'ping', id: 1, sent: 100 })); assert.equal((await pong).id, 1);
    const unauthorized = new WebSocket(url.replace('http', 'ws') + '/ws', { origin: url }); sockets.push(unauthorized); await once(unauthorized, 'open');
    const authClosed = once(unauthorized, 'close'); unauthorized.send(JSON.stringify({ type: 'action', action: 'play', version: 1 })); assert.equal((await authClosed)[0], 4003);
    ws.send(Buffer.from([1, 2, 3])); // Unsupported binary must not crash an authenticated connection/server.
    const denied = new WebSocket(url.replace('http', 'ws') + '/ws', { origin: url }); sockets.push(denied); await once(denied, 'open');
    const deniedClose = once(denied, 'close'); denied.send(JSON.stringify({ type: 'join', code: b.code, token: a.token, latencyMs: 0, active: true }));
    assert.equal((await deniedClose)[0], 4003);
    const idle = new WebSocket(url.replace('http', 'ws') + '/ws', { origin: url }); sockets.push(idle); await once(idle, 'open');
    assert.equal((await once(idle, 'close'))[0], 4000, 'connections that never join must expire');
    const oversized = await socket(b); const overClose = once(oversized, 'close'); oversized.send('x'.repeat(9000)); assert.equal((await overClose)[0], 1009);
    const flood = await socket(b); const flooded = once(flood, 'close'); for (let i = 0; i < 30; i++) flood.send(JSON.stringify({ type: 'get-state' })); assert.equal((await flooded)[0], 4008);
    let rateStatus = 0;
    for (let i = 0; i < 25; i++) rateStatus = (await request('/api/rooms/MISSING/join', { ...json({ name: 'attacker' }), headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `192.0.2.${i}` } })).status;
    assert.equal(rateStatus, 429, 'spoofed forwarded headers must not bypass brute-force protection');
    assert.equal((await request('/healthz')).status, 200);
    assert.equal((await request('/readyz')).status, 200);
    for (const path of ['/api/missing', '/.env', '/.git/config', '/server/index.ts', '/package.json', '/package-lock.json', '/supabase/schema.sql', '/%2eenv', '/%5c.env', '/assets/missing.js', '/ws']) assert.equal((await request(path)).status, 404, path);
    const home = await request('/?room=ROOMA'); assert.match(home.headers.get('x-robots-tag')!, /noindex/);
    assert.match(await home.text(), new RegExp(`rel="canonical" href="${url}/"`));
    assert.match(home.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
    assert.match(await (await request('/sitemap.xml')).text(), /<loc>http:\/\/127\.0\.0\.1:\d+\/<\/loc>/);
  } finally {
    for (const ws of sockets) ws.terminate();
    const exited = child.exitCode === null ? once(child, 'exit') : Promise.resolve(); child.kill('SIGTERM'); await exited;
    await rm(root, { recursive: true, force: true });
  }
});
