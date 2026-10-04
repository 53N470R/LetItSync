import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

async function launch(cloud: boolean, participants: number) {
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port; await new Promise<void>(resolve => probe.close(() => resolve()));
  const root = await mkdtemp(join(tmpdir(), 'letitsync-third-'));
  const sessions = Array.from({ length: participants }, () => ({ id: randomUUID(), token: randomBytes(32).toString('base64url') }));
  const room = { code: 'REVIEW', title: 'Review fixture', tracks: [], updatedAt: Date.now(),
    members: sessions.map((s, i) => ({ id: s.id, name: `Listener ${i}`, tokenHash: createHash('sha256').update(s.token).digest('hex'), expiresAt: Date.now() + 60_000 })),
    timeline: { trackId: null, status: 'idle', position: 0, anchorTime: 0, pauseAt: null, version: 0 },
    shuffle: { enabled: false, history: [], cursor: -1, pool: [], played: [] } };
  if (!cloud) {
    const db = new DatabaseSync(join(root, 'letitsync.sqlite')); db.exec('CREATE TABLE rooms (code TEXT PRIMARY KEY, data TEXT NOT NULL)');
    db.prepare('INSERT INTO rooms VALUES (?, ?)').run(room.code, JSON.stringify(room)); db.close();
  }
  // File runner avoids --input-type leaking into the real metadata worker.
  const runner = join(root, 'runner.mjs');
  await writeFile(runner, `let deletes=0, puts=0, checkpoint; const cloud=${cloud};
    if(cloud) globalThis.fetch=async (url,init={})=>{
      const path=String(url);
      if(path.includes('/rest/v1/')) { if(init.method==='POST') { checkpoint=JSON.parse(init.body); return new Response(null,{status:204}); } return Response.json([{data:${JSON.stringify(room)}}]); }
      if(path.includes('/bucket/')) return Response.json({public:false,file_size_limit:26214400});
      if(init.method==='DELETE') { deletes++; return new Response(null,{status:503}); }
      if(init.method==='POST') { puts++; for await (const chunk of init.body) {} return new Response(null,{status:503}); }
      throw new Error('Unexpected fixture request');
    };
    process.on('message',message=>{ if(message==='stats') process.send({deletes,puts,checkpoint}); if(message==='stop') process.emit('SIGTERM'); });
    await import(${JSON.stringify(new URL('../dist/server/index.js', import.meta.url).href)});`);
  const child = spawn(process.execPath, [runner], { env: { ...process.env, NODE_ENV: 'production', STORAGE_BACKEND: cloud ? 'supabase' : 'local',
    LOCAL_STORAGE_PERSISTENT: 'true', DATA_DIR: root, PORT: String(port), APP_ORIGIN: `https://127.0.0.1:${port}`, PUBLIC_URL: '', TRUST_PROXY: '',
    SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_fixture', SUPABASE_BUCKET: 'letitsync-audio' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let logs = ''; child.stdout.on('data', data => { logs += data; }); child.stderr.on('data', data => { logs += data; });
  const url = `http://127.0.0.1:${port}`;
  const request = (path: string, init: RequestInit = {}) => fetch(url + path, init);
  const stop = async () => { if (child.exitCode === null) { const exited = once(child, 'exit'); child.send('stop'); await exited; } await rm(root, { recursive: true, force: true }); };
  try {
    for (let i = 0; i < 100; i++) { if (child.exitCode !== null) throw new Error(logs); try { if ((await request('/readyz')).ok) return { sessions, request, url, root, stop, stats: async () => { const message = once(child, 'message'); child.send('stats'); return (await message)[0] as any; } }; } catch {} await new Promise(resolve => setTimeout(resolve, 20)); }
    throw new Error('Fixture server did not start: ' + logs);
  } catch (error) { await stop(); throw error; }
}

test('30 legitimate device changes remain connected and leave the timeline unchanged', { timeout: 15_000 }, async () => {
  const server = await launch(false, 30); const sockets: WebSocket[] = [];
  try {
    for (const session of server.sessions) {
      const ws = new WebSocket(server.url.replace('http', 'ws') + '/ws', { origin: server.url.replace('http', 'https') }); sockets.push(ws);
      await once(ws, 'open'); const joined = once(ws, 'message');
      ws.send(JSON.stringify({ type: 'join', code: 'REVIEW', token: session.token, active: true, latencyMs: 280 }));
      assert.equal(JSON.parse(String((await joined)[0])).type, 'joined');
    }
    const auth = { headers: { Authorization: `Bearer ${server.sessions[0].token}` } };
    const before = await (await server.request('/api/rooms/REVIEW', auth)).json() as any;
    await Promise.all(sockets.map((ws, id) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Device burst lost clock traffic')), 2000);
      const receive = (data: WebSocket.RawData) => { const message = JSON.parse(String(data)); if (message.type === 'pong' && message.id === id) { clearTimeout(timer); ws.off('message', receive); resolve(); } };
      ws.on('message', receive); ws.send(JSON.stringify({ type: 'device', active: true, latencyMs: 100 })); ws.send(JSON.stringify({ type: 'ping', id, sent: 1 }));
    })));
    assert.ok(sockets.every(ws => ws.readyState === WebSocket.OPEN));
    const state = await (await server.request('/api/rooms/REVIEW', auth)).json() as any;
    assert.equal(state.listeners.length, 30); assert.ok(state.listeners.every((listener: any) => listener.latencyMs === 100));
    assert.deepEqual(state.timeline, before.timeline); assert.equal(state.timeline.status, 'idle');
    assert.ok(state.listeners.every((listener: any) => !('readyVersion' in listener)));
  } finally { for (const ws of sockets) ws.terminate(); await server.stop(); }
});

test('invalid staged audio never creates cloud deletes; uncertain object writes retain their cleanup outbox', { timeout: 15_000 }, async () => {
  const server = await launch(true, 1);
  try {
    const headers = { Authorization: `Bearer ${server.sessions[0].token}` };
    const upload = (bytes: Buffer, name: string) => { const body = new FormData(); body.append('audio', new Blob([bytes], { type: 'audio/wav' }), name); return server.request('/api/rooms/REVIEW/tracks', { method: 'POST', headers, body }); };
    assert.equal((await upload(Buffer.from('<html>invalid</html>'), 'bad.wav')).status, 400);
    let stats = await server.stats(); assert.equal(stats.puts, 0); assert.equal(stats.deletes, 0); assert.equal(stats.checkpoint[0].data.pendingDeletes?.length || 0, 0);
    const wav = Buffer.alloc(16044); wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16000, 40);
    assert.equal((await upload(wav, 'uncertain.wav')).status, 400);
    stats = await server.stats(); assert.equal(stats.puts, 1); assert.equal(stats.deletes, 1); assert.equal(stats.checkpoint[0].data.pendingDeletes.length, 1);
    assert.equal((await upload(Buffer.from('invalid again'), 'bad-again.wav')).status, 400);
    stats = await server.stats(); assert.equal(stats.deletes, 1); assert.equal(stats.checkpoint[0].data.pendingDeletes.length, 1);
    assert.deepEqual(await readdir(join(server.root, 'audio')), []);
  } finally { await server.stop(); }
});
