import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../server/storage.js';
import { DatabaseSync } from 'node:sqlite';
import { limits } from '../server/security.js';

test('object reservations count artwork and pending deletions before admitting another upload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'letitsync-objects-'));
  const previous = { backend: process.env.STORAGE_BACKEND, root: process.env.DATA_DIR, persistent: process.env.LOCAL_STORAGE_PERSISTENT, tracks: limits.tracks };
  let storage: Storage | undefined;
  try {
    process.env.STORAGE_BACKEND = 'local'; process.env.DATA_DIR = root; process.env.LOCAL_STORAGE_PERSISTENT = 'true'; limits.tracks = 3;
    storage = await Storage.open();
    const release = storage.reserve(100, 2);
    assert.throws(() => storage!.reserve(100, 2), /object limit/);
    const last = storage.reserve(100); assert.throws(() => storage!.reserve(1), /object limit/);
    release(); release(); last();
    storage.save({ code: 'TEST', tracks: [{ bytes: 10, artworkBytes: 10, artworkFilename: 'cover.png' }], pendingDeletes: [{ filename: 'old.mp3', bytes: 10 }] } as any);
    assert.throws(() => storage!.reserve(1), /object limit/);
    assert.throws(() => storage!.reserve(1, 0), /object count/);
  } finally {
    await storage?.close(); limits.tracks = previous.tracks;
    for (const [key, value] of [['STORAGE_BACKEND', previous.backend], ['DATA_DIR', previous.root], ['LOCAL_STORAGE_PERSISTENT', previous.persistent]]) { if (value === undefined) delete process.env[key!]; else process.env[key!] = value; }
    await rm(root, { recursive: true, force: true });
  }
});

test('provider JSON bodies have a bounded size and private errors', async () => {
  const names = ['STORAGE_BACKEND', 'DATA_DIR', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_BUCKET'];
  const saved = new Map(names.map(name => [name, process.env[name]])), originalFetch = globalThis.fetch;
  const root = await mkdtemp(join(tmpdir(), 'letitsync-json-'));
  try {
    Object.assign(process.env, { STORAGE_BACKEND: 'supabase', DATA_DIR: root, SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_fixture', SUPABASE_BUCKET: 'letitsync-audio' });
    globalThis.fetch = (async (url: any) => String(url).includes('/bucket/') ? new Response(' '.repeat(65_537) + '{"public":false}') : Response.json([])) as typeof fetch;
    await assert.rejects(Storage.open(), /Provider JSON response exceeds its size limit/);
  } finally {
    globalThis.fetch = originalFetch; for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(root, { recursive: true, force: true });
  }
});

test('cloud storage keeps secrets server-side, rejects public buckets and refuses unsafe redirects/objects', async () => {
  const names = ['STORAGE_BACKEND', 'DATA_DIR', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_BUCKET'];
  const saved = new Map(names.map(name => [name, process.env[name]])); const originalFetch = globalThis.fetch;
  const root = await mkdtemp(join(tmpdir(), 'letitsync-storage-')); let storage: Storage | undefined;
  const filename = '12345678-1234-4234-8234-123456789abc.mp3'; let publicBucket = false; let badLink = false;
  try {
    Object.assign(process.env, { STORAGE_BACKEND: 'supabase', DATA_DIR: root, SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_fixture', SUPABASE_BUCKET: 'letitsync-audio' });
    globalThis.fetch = (async (url: string | URL | Request, init: RequestInit) => {
      assert.equal(init.redirect, 'error'); assert.equal(new Headers(init.headers).get('apikey'), 'sb_secret_test_fixture');
      assert.equal(new Headers(init.headers).get('authorization'), null, 'secret keys must not be sent as JWTs');
      const path = String(url);
      if (path.includes('/rest/v1/')) return Response.json([]);
      if (path.includes('/bucket/')) return Response.json({ public: publicBucket, file_size_limit: 26214400 });
      if (path.includes('/object/sign/')) return Response.json({ signedURL: badLink ? '/object/sign/../secret?token=bad' : `/object/sign/letitsync-audio/${filename}?token=fixture` });
      if (path.endsWith(`/object/letitsync-audio/${filename}`) && init.method === 'POST') {
        assert.equal(new Headers(init.headers).get('cache-control'), 'private, no-store, max-age=0', 'private media must not inherit provider cache defaults');
        const chunks: Buffer[] = [];
        for await (const chunk of init.body as unknown as AsyncIterable<Buffer>) chunks.push(chunk);
        assert.equal(Buffer.concat(chunks).toString(), 'private fixture audio');
        return new Response(null, { status: 200 });
      }
      throw new Error('Unexpected provider request');
    }) as typeof fetch;
    publicBucket = true; await assert.rejects(Storage.open(), /private/); publicBucket = false;
    storage = await Storage.open();
    await writeFile(storage.localPath(filename), 'private fixture audio');
    await storage.putFile(filename, 'audio/mpeg');
    assert.throws(() => storage!.localPath('../.env')); await assert.rejects(storage.removeFile('../.env'));
    assert.match(await storage.signedUrl(filename), /^https:\/\/fixture.supabase.co\/storage\/v1\/object\/sign\//);
    badLink = true; await assert.rejects(storage.signedUrl(filename), /valid download URL/);
    await storage.close(); storage = undefined;
    process.env.SUPABASE_URL = 'https://localhost'; await assert.rejects(Storage.open(), /hosted HTTPS/);
  } finally {
    if (storage) await storage.close(); globalThis.fetch = originalFetch;
    for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(root, { recursive: true, force: true });
  }
});

test('storage reservations include concurrent uploads and release exactly once; failed writes mark health bad', async () => {
  const names = ['STORAGE_BACKEND', 'DATA_DIR', 'MAX_LIBRARY_MB', 'LOCAL_STORAGE_PERSISTENT']; const saved = new Map(names.map(name => [name, process.env[name]]));
  const root = await mkdtemp(join(tmpdir(), 'letitsync-quota-')); let storage: Storage | undefined;
  try {
    Object.assign(process.env, { STORAGE_BACKEND: 'local', DATA_DIR: root, MAX_LIBRARY_MB: '1', LOCAL_STORAGE_PERSISTENT: 'true' }); storage = await Storage.open();
    const release = storage.reserve(700_000); assert.throws(() => storage!.reserve(400_000), /full/);
    release(); release(); const full = storage.reserve(1_048_576); assert.throws(() => storage!.reserve(1), /full/); full();
    assert.throws(() => storage!.reserve(NaN)); assert.throws(() => storage!.reserve(-1));
    (storage as any).db.exec('PRAGMA query_only=ON');
    assert.throws(() => storage!.save({ code: 'TEST' } as any), /storage is unavailable/); assert.equal(storage.healthy, false);
    (storage as any).db.exec('PRAGMA query_only=OFF'); await storage.close(); storage = undefined;
    const db = new DatabaseSync(join(root, 'letitsync.sqlite')); db.prepare('INSERT INTO rooms VALUES (?, ?)').run('BAD', '{"code":"BAD","tracks":[],"members":[]}'); db.close();
    await assert.rejects(Storage.open(), /Invalid saved room/);
  } finally {
    if (storage) await storage.close(); for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(root, { recursive: true, force: true });
  }
});

test('cloud outage retains coalesced snapshots for retry without blocking room controls', async () => {
  const names = ['STORAGE_BACKEND', 'DATA_DIR', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_BUCKET'];
  const saved = new Map(names.map(name => [name, process.env[name]])); const originalFetch = globalThis.fetch;
  const root = await mkdtemp(join(tmpdir(), 'letitsync-retry-')); let storage: Storage | undefined; let failing = true; let persisted: any;
  try {
    Object.assign(process.env, { STORAGE_BACKEND: 'supabase', DATA_DIR: root, SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_fixture', SUPABASE_BUCKET: 'letitsync-audio' });
    globalThis.fetch = (async (url: string | URL | Request, init: RequestInit) => {
      if (init.method === 'POST') { if (failing) return new Response('private provider diagnostics', { status: 503 }); persisted = JSON.parse(String(init.body)); return new Response(null, { status: 204 }); }
      return String(url).includes('/bucket/') ? Response.json({ public: false, file_size_limit: 26214400 }) : Response.json([]);
    }) as typeof fetch;
    storage = await Storage.open(); storage.save({ code: 'TEST', timeline: { version: 1 } } as any);
    await assert.rejects(storage.flush(), /Supabase request failed \(503\)/); assert.equal(storage.healthy, false);
    storage.save({ code: 'TEST', timeline: { version: 2 } } as any); failing = false;
    await storage.flush(); assert.equal(storage.healthy, true); assert.equal(persisted[0].data.timeline.version, 2);
    await storage.close(); storage = undefined;
  } finally { if (storage) await storage.close(); globalThis.fetch = originalFetch; for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } await rm(root, { recursive: true, force: true }); }
});
