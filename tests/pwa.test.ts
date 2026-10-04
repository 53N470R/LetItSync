import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('service worker removes only owned old caches and never caches private responses', async () => {
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const listeners = new Map<string, (event: any) => any>(); const removed: string[] = []; let claimed = false;
  runInNewContext(await readFile(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    self: { addEventListener: (type: string, handler: any) => listeners.set(type, handler), skipWaiting: () => Promise.resolve(), clients: { claim: () => { claimed = true; } } },
    caches: { keys: async () => ['blastloop-v20', 'letitsync-v1.7.1', 'letitsync-v1.7.2', `letitsync-v${version}`, 'unrelated'], delete: async (key: string) => { removed.push(key); } },
    Response, fetch: async () => { throw new Error('offline'); }
  });
  let completed!: Promise<void>; listeners.get('activate')!({ waitUntil: (task: Promise<void>) => { completed = task; } }); await completed;
  assert.deepEqual(removed, ['blastloop-v20', 'letitsync-v1.7.1', 'letitsync-v1.7.2']); assert.equal(claimed, true);
  for (const url of ['/api/rooms/PRIVATE', '/api/rooms/PRIVATE/audio/song', '/media/PRIVATE/artwork/song', '/assets/app.js']) {
    listeners.get('fetch')!({ request: { url, mode: 'cors', headers: { Authorization: 'Bearer private-test-token' } }, respondWith: () => assert.fail('private requests must not be intercepted') });
  }
  let response!: Promise<Response>;
  listeners.get('fetch')!({ request: { url: 'https://fixture/?room=PRIVATE', mode: 'navigate' }, respondWith: (task: Promise<Response>) => { response = task; } });
  const offline = await response; assert.match(offline.headers.get('content-type')!, /text\/html/);
  const body = await offline.text(); assert.match(body, /You’re offline/); assert.ok(!body.includes('PRIVATE')); assert.ok(!body.includes('private-test-token'));
});

test('PWA has real PNG fallbacks for Chromium and Apple home-screen icons', async () => {
  const manifest = JSON.parse(await readFile(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(manifest.start_url, '/'); assert.equal(manifest.scope, '/'); assert.equal(manifest.display, 'standalone');
  for (const [filename, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]] as const) {
    const image = await readFile(new URL('../public/' + filename, import.meta.url));
    assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a'); assert.equal(image.readUInt32BE(16), size); assert.equal(image.readUInt32BE(20), size);
    if (size !== 180) assert.ok(manifest.icons.some((icon: any) => icon.src === '/' + filename && icon.sizes === `${size}x${size}` && icon.type === 'image/png'));
  }
  assert.match(await readFile(new URL('../index.html', import.meta.url), 'utf8'), /apple-touch-icon" sizes="180x180" href="\/apple-touch-icon.png/);
});
