import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { request } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

test('production serves authenticated artwork, enforces expiry and emits correct SEO/security headers', { timeout: 20_000 }, async () => {
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port; await new Promise<void>(resolve => probe.close(() => resolve()));
  const root = await mkdtemp(join(tmpdir(), 'letitsync-production-'));
  await mkdir(join(root, 'audio'));
  const id = '12345678-1234-4234-8234-123456789abc', token = 'A'.repeat(43), expires = Date.now() + 4000;
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await writeFile(join(root, 'audio', id + '.png'), image); await writeFile(join(root, 'audio', id + '.wav'), Buffer.alloc(44));
  const db = new DatabaseSync(join(root, 'letitsync.sqlite')); db.exec('CREATE TABLE rooms (code TEXT PRIMARY KEY, data TEXT NOT NULL)');
  db.prepare('INSERT INTO rooms VALUES (?, ?)').run('SECURE', JSON.stringify({ code: 'SECURE', title: 'Production fixture', updatedAt: Date.now(),
    tracks: [{ id, title: 'Song', artist: 'Fixture', album: '', duration: 1, bytes: 44, mime: 'audio/wav', artwork: '/bad-legacy-path', artworkFilename: id + '.png', artworkBytes: image.length, filename: id + '.wav', uploadedBy: 'Fixture' }],
    members: [{ id, name: 'Fixture', tokenHash: createHash('sha256').update(token).digest('hex'), expiresAt: expires }],
    timeline: { trackId: null, status: 'idle', position: 0, anchorTime: 0, pauseAt: null, version: 0 },
    shuffle: { enabled: false, history: [], cursor: -1, played: [], pool: [id] } })); db.close();
  const env = { ...process.env, NODE_ENV: 'production', STORAGE_BACKEND: 'local', LOCAL_STORAGE_PERSISTENT: 'true', DATA_DIR: root, PORT: String(port), APP_ORIGIN: 'https://letitsync.example', PUBLIC_URL: '', TRUST_PROXY: '' };
  const child = spawn(process.execPath, ['dist/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] }); let logs = ''; let ws: WebSocket | undefined;
  child.stdout.on('data', data => { logs += String(data); }); child.stderr.on('data', data => { logs += String(data); });
  const get = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: any; body: Buffer }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, headers: { Host: 'letitsync.example', ...headers } }, response => {
      const data: Buffer[] = []; response.on('data', chunk => data.push(chunk)); response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(data) }));
    }); req.on('error', reject); req.end();
  });
  try {
    for (let i = 0; i < 100; i++) { if (child.exitCode !== null) throw new Error(logs); try { if ((await get('/healthz', { Host: 'internal-probe' })).status === 200) break; } catch {} await new Promise(resolve => setTimeout(resolve, 25)); }
    const home = await get('/'); assert.equal(home.status, 200);
    assert.equal(home.headers['strict-transport-security'], 'max-age=31536000');
    assert.match(home.body.toString(), /rel="canonical" href="https:\/\/letitsync.example\/"/);
    assert.ok(!home.body.includes(Buffer.from('__PUBLIC_URL__')));
    assert.match(home.headers['content-security-policy'], /script-src 'self' 'sha256-/);
    assert.ok(!home.headers['content-security-policy'].includes("script-src 'self' 'unsafe-inline'"));
    assert.equal((await get('/', { Host: 'attacker.example' })).status, 403);
    assert.match((await get('/?room=SECURE')).headers['x-robots-tag'], /noindex/);
    assert.match((await get('/sitemap.xml')).body.toString(), /https:\/\/letitsync.example\//);
    const ld = JSON.parse(home.body.toString().match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]);
    assert.equal(ld['@type'], 'WebApplication'); assert.equal(ld.url, 'https://letitsync.example/');
    for (const property of ['og:url', 'og:image']) {
      const value = home.body.toString().match(new RegExp(`property="${property}" content="([^"]+)"`))![1]; assert.equal(new URL(value).origin, 'https://letitsync.example');
    }
    for (const [path, mime] of [['/robots.txt', 'text/plain'], ['/sitemap.xml', 'application/xml'], ['/manifest.webmanifest', 'application/manifest+json'], ['/icon.svg', 'image/svg+xml'], ['/social-card.png', 'image/png'], ['/icon-192.png', 'image/png'], ['/icon-512.png', 'image/png'], ['/apple-touch-icon.png', 'image/png']]) {
      const asset = await get(path); assert.equal(asset.status, 200); assert.ok(asset.headers['content-type'].startsWith(mime), path);
    }
    const js = home.body.toString().match(/src="(\/assets\/[^\"]+\.js)"/)![1];
    const script = await get(js); assert.match(script.headers['content-type'], /javascript/); assert.match(script.headers['cache-control'], /immutable/);
    assert.equal((await get('/sw.js')).headers['cache-control'], 'no-cache');
    const directIndex = await get('/index.html'); assert.equal(directIndex.status, 308); assert.equal(directIndex.headers.location, 'https://letitsync.example/');
    const auth = { Authorization: `Bearer ${token}` };
    assert.equal((await get(`/media/SECURE/artwork/${id}`)).status, 401);
    const art = await get(`/media/SECURE/artwork/${id}`, auth);
    assert.equal(art.status, 200); assert.equal(art.headers['cache-control'], 'no-store'); assert.deepEqual(art.body, image);
    const state = JSON.parse((await get('/api/rooms/SECURE', auth)).body.toString());
    assert.equal(state.tracks[0].artwork, `/media/SECURE/artwork/${id}`);
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: 'https://letitsync.example', headers: { Host: 'letitsync.example' } }); await once(ws, 'open');
    const joined = once(ws, 'message'); ws.send(JSON.stringify({ type: 'join', code: 'SECURE', token, active: true, latencyMs: 280 })); assert.equal(JSON.parse(String((await joined)[0])).type, 'joined');
    await new Promise(resolve => setTimeout(resolve, Math.max(0, expires - Date.now() + 30)));
    const closed = once(ws, 'close'); ws.send(JSON.stringify({ type: 'ping', id: 1, sent: 100 })); assert.equal((await closed)[0], 4003);
    assert.equal((await get('/api/rooms/SECURE', auth)).status, 401);
    assert.equal((await get('/healthz')).status, 200);
  } finally { ws?.terminate(); const exited = child.exitCode === null ? once(child, 'exit') : Promise.resolve(); child.kill('SIGTERM'); await exited; await rm(root, { recursive: true, force: true }); }
});

test('production refuses missing public URL and accidental development mode', async () => {
  for (const args of [[], ['--dev']]) {
    const env = { ...process.env, NODE_ENV: 'production', APP_ORIGIN: '', PUBLIC_URL: '', STORAGE_BACKEND: 'local' };
    const child = spawn(process.execPath, ['dist/server/index.js', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] }); let output = '';
    child.stderr.on('data', data => { output += String(data); }); const [code] = await once(child, 'exit');
    assert.notEqual(code, 0); assert.match(output, args.length ? /Development server is forbidden/ : /Set APP_ORIGIN/);
  }
});
