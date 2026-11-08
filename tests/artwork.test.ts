import test from 'node:test';
import assert from 'node:assert/strict';
import { acquireArtwork, clearArtwork } from '../src/private-artwork.js';

test('artwork eviction preserves displayed URLs and leaving aborts/revokes private cache', async () => {
  const original = { fetch: globalThis.fetch, create: URL.createObjectURL, revoke: URL.revokeObjectURL }; let next = 0;
  const revoked = new Set<string>(); const signals: AbortSignal[] = [];
  globalThis.fetch = (async (_path: any, init: any) => { signals.push(init.signal); assert.equal(init.cache, 'no-store'); return new Response(new Blob([Buffer.alloc(32)], { type: 'image/png' })); }) as typeof fetch;
  URL.createObjectURL = () => `blob:fixture-${next++}`; URL.revokeObjectURL = url => { revoked.add(url); };
  const session = { code: 'TEST', token: 'A'.repeat(43), listenerId: '12345678-1234-4234-8234-123456789abc', name: 'Fixture' };
  const path = (n: number) => `/media/TEST/artwork/${n.toString(16).padStart(8, '0')}-1234-4234-8234-123456789abc`;
  try {
    clearArtwork(); const displayed = acquireArtwork(path(0), session); const url = await displayed.url;
    for (let i = 1; i < 72; i++) { const image = acquireArtwork(path(i), session); await image.url; image.release(); }
    assert.equal(revoked.has(url), false, 'LRU must not revoke an image still displayed');
    displayed.release(); displayed.release(); const newer = acquireArtwork(path(100), session); await newer.url; newer.release();
    await Promise.resolve(); assert.equal(revoked.has(url), true);
    clearArtwork(); await Promise.resolve(); assert.ok(signals.every(signal => signal.aborted));
    assert.throws(() => acquireArtwork('/media/OTHER/artwork/' + session.listenerId, session));
  } finally { clearArtwork(); globalThis.fetch = original.fetch; URL.createObjectURL = original.create; URL.revokeObjectURL = original.revoke; }
});
