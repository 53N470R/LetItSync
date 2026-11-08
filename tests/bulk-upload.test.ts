import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { uploadSelection, UploadRequestError, type UploadResult } from '../src/uploads.js';

function audioFiles(count: number): File[] {
  const wav = Buffer.alloc(16044); wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16000, 40);
  return Array.from({ length: count }, (_, i) => new File([wav], `song-${i}.wav`, { type: 'audio/wav' }));
}

async function server() {
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const root = await mkdtemp(join(tmpdir(), 'letitsync-bulk-')), url = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, NODE_ENV: 'development',
    STORAGE_BACKEND: 'local', DATA_DIR: root, APP_ORIGIN: url, PUBLIC_URL: '', TRUST_PROXY: '', PORT: String(port),
    MAX_UPLOAD_MB: '25', MAX_ROOM_MB: '200', MAX_LIBRARY_MB: '800' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; child.stdout.on('data', data => { logs += data; }); child.stderr.on('data', data => { logs += data; });
  const request = (path: string, init?: RequestInit) => fetch(url + path, init);
  const stop = async () => {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    await rm(root, { recursive: true, force: true });
  };
  try {
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error(logs);
      try { if ((await request('/readyz')).ok) return { request, stop }; } catch {}
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Upload fixture did not start: ' + logs);
  } catch (error) { await stop(); throw error; }
}

test('a full permitted 20-file batch is accepted, while 21 files remain rejected', { timeout: 20_000 }, async () => {
  const fixture = await server();
  try {
    const created = await fixture.request('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bulk tester', code: 'BULK' }) });
    const session = await created.json() as { token: string };
    const headers = { Authorization: `Bearer ${session.token}` };
    const upload = (count: number) => {
      const body = new FormData(); for (const file of audioFiles(count)) body.append('audio', file);
      return fixture.request('/api/rooms/BULK/tracks', { method: 'POST', headers, body });
    };
    const accepted = await upload(20);
    assert.equal(accepted.status, 201, await accepted.text());
    const rejected = await upload(21);
    assert.equal(rejected.status, 413);
    const state = await (await fixture.request('/api/rooms/BULK', { headers })).json() as { tracks: unknown[] };
    assert.equal(state.tracks.length, 20, 'the over-limit request must not add any tracks');
  } finally { await fixture.stop(); }
});

test('one selection adds all 90 real audio files once to the authenticated library', { timeout: 25_000 }, async () => {
  const fixture = await server();
  try {
    const created = await fixture.request('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bulk tester', code: 'NINETY' }) });
    const session = await created.json() as { token: string }, headers = { Authorization: `Bearer ${session.token}` };
    const batches: number[] = [], progress: number[] = [];
    const result = await uploadSelection(audioFiles(90), async batch => {
      batches.push(batch.length);
      const body = new FormData(); for (const file of batch) body.append('audio', file);
      const response = await fixture.request('/api/rooms/NINETY/tracks', { method: 'POST', headers, body });
      const result = await response.json() as UploadResult & { error?: string };
      if (!response.ok) throw new UploadRequestError(result.error || 'Upload failed.', response.status);
      return result;
    }, { onProgress: value => progress.push(value) });
    assert.deepEqual(result, { uploaded: 90, rejected: [] });
    assert.deepEqual(batches, [20, 20, 20, 20, 10]);
    const state = await (await fixture.request('/api/rooms/NINETY', { headers })).json() as { tracks: { id: string; title: string }[] };
    assert.equal(state.tracks.length, 90);
    assert.equal(new Set(state.tracks.map(track => track.id)).size, 90);
    assert.equal(new Set(state.tracks.map(track => track.title)).size, 90);
    assert.equal(progress.at(-1), 100);
    assert.ok(progress.every((value, index) => !index || value >= progress[index - 1]));
    assert.equal((await fixture.request('/readyz')).status, 200);
  } finally { await fixture.stop(); }
});
