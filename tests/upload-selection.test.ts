import test from 'node:test';
import assert from 'node:assert/strict';
import { uploadBatches, uploadSelection, UploadRequestError, retryAfter } from '../src/uploads.js';

const files = (count: number, size = 1024) => Array.from({ length: count }, (_, i) => ({ name: `song-${i}.mp3`, size }));

test('90 larger songs are partitioned by bytes as well as file count, preserving selection order', () => {
  const selected = files(90, 6 * 1024 ** 2), batches = uploadBatches(selected);
  assert.equal(batches.length, 18);
  assert.ok(batches.every(batch => batch.length === 5));
  assert.ok(batches.every(batch => batch.reduce((sum, file) => sum + file.size, 0) < 32 * 1024 ** 2));
  assert.deepEqual(batches.flat(), selected);
  assert.deepEqual(uploadBatches(files(41)).map(batch => batch.length), [20, 20, 1]);
  assert.deepEqual(uploadBatches([]), []);
});

test('a smaller proxy limit splits only uncommitted batches; all 90 songs arrive exactly once', async () => {
  const selected = files(90), accepted: typeof selected = [], progress: number[] = [];
  const result = await uploadSelection(selected, async (batch, update) => {
    update(1);
    if (batch.length > 6) throw new UploadRequestError('Upload request too large.', 413);
    accepted.push(...batch); return { uploaded: batch.length, rejected: [] };
  }, { onProgress: value => progress.push(value) });
  assert.deepEqual(result, { uploaded: 90, rejected: [] }); assert.deepEqual(accepted, selected);
  assert.ok(progress.slice(0, -1).every(value => value < 100));
  assert.equal(progress.at(-1), 100);
  assert.ok(progress.every((value, i) => !i || value >= progress[i - 1]));
});

test('rate limiting waits and retries without duplicating an accepted batch', async () => {
  let attempts = 0; const accepted: string[] = [];
  const result = await uploadSelection(files(21), async batch => {
    if (!attempts++) throw new UploadRequestError('Too many requests.', 429, 1);
    accepted.push(...batch.map(file => file.name)); return { uploaded: batch.length, rejected: [] };
  });
  assert.equal(result.uploaded, 21); assert.equal(attempts, 3); assert.equal(new Set(accepted).size, 21);
  let denied = 0;
  await assert.rejects(uploadSelection(files(1), async () => { denied++; throw new UploadRequestError('Busy.', 429, 0); }), /Busy/);
  assert.equal(denied, 4, 'retries must have a finite budget');
});

test('leaving during a rate-limit wait cancels the selection before another request', async () => {
  const controller = new AbortController(); let attempts = 0;
  const uploading = uploadSelection(files(90), async () => { attempts++; throw new UploadRequestError('Busy.', 429, 10_000); }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(uploading, { name: 'AbortError' }); assert.equal(attempts, 1);
});

test('ambiguous server failures are not replayed and report previously committed songs', async () => {
  let attempts = 0;
  await assert.rejects(uploadSelection(files(25), async batch => {
    if (attempts++) throw new UploadRequestError('Saving the library is delayed.', 503);
    return { uploaded: batch.length, rejected: [] };
  }), /20 tracks were added.*Saving the library is delayed/);
  assert.equal(attempts, 2);
});

test('storage quotas stop the selection instead of repeatedly splitting or bypassing the limit', async () => {
  let attempts = 0;
  await assert.rejects(uploadSelection(files(90), async () => { attempts++; throw new UploadRequestError('The room library is full.', 413); }), /library is full/);
  assert.equal(attempts, 1);
});

test('an individually oversized song and rejected audio do not prevent later valid songs', async () => {
  const selected = files(25); let attempts = 0;
  const result = await uploadSelection(selected, async batch => {
    attempts++;
    if (batch.some(file => file.name === 'song-0.mp3')) throw new UploadRequestError('Upload request too large.', 413);
    const rejected = batch.filter(file => file.name === 'song-1.mp3').map(file => file.name + ': Invalid audio.');
    return { uploaded: batch.length - rejected.length, rejected };
  });
  assert.equal(result.uploaded, 23); assert.equal(result.rejected.length, 2); assert.ok(attempts < 20);
});

test('Retry-After parsing bounds waits and does not turn an absent header into a busy loop', () => {
  assert.equal(retryAfter(null), undefined); assert.equal(retryAfter(''), undefined); assert.equal(retryAfter('nonsense'), undefined);
  assert.equal(retryAfter('-1'), undefined); assert.equal(retryAfter('60'), 60_000); assert.equal(retryAfter('10000'), 120_000);
});


test('transfer progress follows bytes and stays below completion while the server responds', async () => {
  const selected = [{ name: 'audio.wav', size: 22_300_000 }];
  const progress: number[] = [];
  let finish!: () => void;
  const finalizing = new Promise<void>(resolve => { finish = resolve; });
  const request = uploadSelection(selected, async (_batch, transfer) => {
    transfer(.5);
    transfer(1);
    await finalizing;
    return { uploaded: 1, rejected: [] };
  }, { onProgress: percent => progress.push(percent) });
  assert.deepEqual(progress, [0, 50, 99]);
  finish();
  assert.equal((await request).uploaded, 1);
  assert.equal(progress.at(-1), 100);
});
