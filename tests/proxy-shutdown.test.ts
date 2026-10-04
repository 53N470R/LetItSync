import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as netServer, connect } from 'node:net';
import { createServer as httpsServer, request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { readFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

for (const signal of ['SIGTERM', 'SIGINT']) test(`HTTPS/WSS proxy preserves auth, clock traffic, reconnects and safe ${signal} shutdown during an upload`, { timeout: 25_000 }, async () => {
  const probe = netServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port; await new Promise<void>(resolve => probe.close(() => resolve()));
  const root = await mkdtemp(join(tmpdir(), 'letitsync-proxy-'));
  // IPC emits the actual signal handler on Windows, whose child.kill otherwise force-terminates.
  const runner = `process.on('message', message => { if (message === 'SIGTERM' || message === 'SIGINT') { process.emit(message); process.emit(message); } }); await import('./dist/server/index.js');`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', runner], { env: { ...process.env, NODE_ENV: 'production', STORAGE_BACKEND: 'local',
    LOCAL_STORAGE_PERSISTENT: 'true', DATA_DIR: root, PORT: String(port), APP_ORIGIN: 'https://letitsync.example', PUBLIC_URL: '', TRUST_PROXY: '127.0.0.1/32', MAX_UPLOAD_MB: '1' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let logs = ''; child.stdout.on('data', data => { logs += String(data); }); child.stderr.on('data', data => { logs += String(data); });
  // This self-signed fixture key is public test data, never a deployment certificate/credential.
  const proxy = httpsServer({ cert: await readFile(new URL('./fixtures/localhost-test-cert.pem', import.meta.url)), key: await readFile(new URL('./fixtures/localhost-test-key.pem', import.meta.url)) }, (req, res) => {
    const upstream = httpRequest({ hostname: '127.0.0.1', port, path: req.url, method: req.method,
      headers: { ...req.headers, host: 'letitsync.example', 'x-forwarded-for': '192.0.2.10', 'x-forwarded-proto': 'https' } }, response => { res.writeHead(response.statusCode!, response.headers); response.pipe(res); });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); }); req.pipe(upstream);
  });
  const tunnels = new Set<ReturnType<typeof connect>>();
  proxy.on('upgrade', (req, socket, head) => {
    const upstream = connect(port, '127.0.0.1'); tunnels.add(upstream);
    upstream.on('connect', () => {
      const headers = { ...req.headers, host: 'letitsync.example', 'x-forwarded-for': '192.0.2.10', 'x-forwarded-proto': 'https' };
      upstream.write(`GET ${req.url} HTTP/1.1\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`); if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    }); upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy()); socket.on('close', () => upstream.destroy()); upstream.on('close', () => { tunnels.delete(upstream); socket.destroy(); });
  });
  proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening'); const proxyPort = (proxy.address() as { port: number }).port;
  const sockets: WebSocket[] = [];
  const request = (path: string, body?: object, headers: Record<string, string> = {}) => new Promise<{ status: number; body: string; headers: any }>((resolve, reject) => {
    const req = httpsRequest({ hostname: '127.0.0.1', port: proxyPort, rejectUnauthorized: false, path, method: body ? 'POST' : 'GET',
      headers: { Host: 'letitsync.example', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, response => {
      let data = ''; response.on('data', chunk => { data += String(chunk); }); response.on('end', () => resolve({ status: response.statusCode!, body: data, headers: response.headers }));
    }); req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  async function attach(session: any) {
    const ws = new WebSocket(`wss://127.0.0.1:${proxyPort}/ws`, { rejectUnauthorized: false, origin: 'https://letitsync.example', headers: { Host: 'letitsync.example' } }); sockets.push(ws); await once(ws, 'open');
    const joined = once(ws, 'message'); ws.send(JSON.stringify({ type: 'join', code: session.code, token: session.token, active: true, latencyMs: 280 })); assert.equal(JSON.parse(String((await joined)[0])).type, 'joined'); return ws;
  }
  try {
    for (let i = 0; i < 100; i++) { if (child.exitCode !== null) throw new Error(logs); try { if ((await request('/healthz')).status === 200) break; } catch {} await new Promise(resolve => setTimeout(resolve, 20)); }
    const created = await request('/api/rooms', { code: 'PROXY', name: 'Listener' }); assert.equal(created.status, 201); const session = JSON.parse(created.body);
    assert.equal((await request('/readyz')).status, 200);
    const home = await request('/'); assert.match(home.body, /https:\/\/letitsync.example\//); assert.match(home.headers['content-security-policy'], /wss:\/\/letitsync.example/);
    let ws = await attach(session);
    const pongs = new Set<number>(); const allPongs = new Promise<void>(resolve => { ws.on('message', data => { const message = JSON.parse(String(data)); if (message.type === 'pong') { pongs.add(message.id); assert.ok(message.serverTime >= message.received); if (pongs.size === 30) resolve(); } }); });
    for (let id = 0; id < 30; id++) ws.send(JSON.stringify({ type: 'ping', id, sent: performance.now() })); await allPongs; assert.equal(pongs.size, 30, 'clock bursts must not hit command limits');
    const disconnected = once(ws, 'close'); ws.close(); await disconnected; ws = await attach(session);
    const inviteOrigin = await request('/api/rooms/PROXY/join', { name: 'Blocked' }, { Origin: 'https://letitsync.example.attacker.com' }); assert.equal(inviteOrigin.status, 403);
    let last = 0; for (let i = 0; i < 25; i++) last = (await request('/api/rooms/MISSING/join', { name: 'Probe' }, { 'X-Forwarded-For': `198.51.100.${i}` })).status;
    assert.equal(last, 429, 'trusted proxy replaces rather than trusts user-supplied forwarding headers');
    const upload = httpRequest({ hostname: '127.0.0.1', port, path: '/api/rooms/PROXY/tracks', method: 'POST', headers: { Host: 'letitsync.example', Authorization: `Bearer ${session.token}`, 'Content-Type': 'multipart/form-data; boundary=shutdown-fixture' } }); upload.on('error', () => {});
    upload.write('--shutdown-fixture\r\nContent-Disposition: form-data; name="audio"; filename="pending.wav"\r\nContent-Type: audio/wav\r\n\r\n'); upload.write(Buffer.alloc(1000));
    for (let i = 0; i < 100 && !(await readdir(join(root, 'audio'))).length; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await readdir(join(root, 'audio'))).length, 1);
    const wsClosed = once(ws, 'close'), exited = once(child, 'exit'); child.send(signal);
    assert.equal((await wsClosed)[0], 1001); assert.equal((await exited)[0], 0, logs); upload.destroy();
    assert.equal((await readdir(join(root, 'audio'))).length, 0, 'graceful shutdown removes incomplete multipart staging files');
  } finally {
    for (const ws of sockets) ws.terminate(); for (const socket of tunnels) socket.destroy(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve()));
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; } await rm(root, { recursive: true, force: true });
  }
});
