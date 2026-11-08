import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

test('tiny malformed containers cannot allocate buffers from forged chunk sizes', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'letitsync-metadata-'));
  try {
    // Block dangerous allocations before they happen; this regression never allocates the forged sizes.
    const runner = join(root, 'allocation-guard.mjs');
    await writeFile(runner, `import {parentPort} from 'node:worker_threads';
      const Native=Uint8Array;
      globalThis.Uint8Array=new Proxy(Native,{construct(target,args,newTarget){
        if(typeof args[0]==='number' && args[0]>1000000){parentPort.postMessage({oversizedAllocation:args[0]});throw new Error('Allocation blocked by regression guard');}
        return Reflect.construct(target,args,newTarget);
      }});
      await import(${JSON.stringify(new URL('../dist/server/metadata-worker.js', import.meta.url).href)});
      parentPort.close();`);
    const wav = Buffer.alloc(20); wav.write('RIFF'); wav.writeUInt32LE(12, 4); wav.write('WAVECSET', 8); wav.writeUInt32LE(1_073_741_824, 16);
    const aiff = Buffer.alloc(20); aiff.write('FORM'); aiff.writeUInt32BE(12, 4); aiff.write('AIFFNAME', 8); aiff.writeUInt32BE(1_073_741_824, 16);
    const flac = Buffer.from('664c614384ffffff', 'hex');
    const id3 = Buffer.from('4944330400007f7f7f7f', 'hex');
    const findings: [string, number[]][] = [];
    for (const [extension, bytes] of [['wav', wav], ['aiff', aiff], ['flac', flac], ['mp3', id3]] as const) {
      const path = join(root, `forged.${extension}`); await writeFile(path, bytes);
      const worker = new Worker(runner, { workerData: { path }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 64 } });
      const messages: any[] = []; worker.on('message', message => messages.push(message));
      assert.equal((await once(worker, 'exit'))[0], 0);
      findings.push([extension, messages.filter(message => message.oversizedAllocation).map(message => message.oversizedAllocation)]);
      assert.ok(messages.some(message => message.error), `${extension} must reject malformed metadata`);
    }
    assert.deepEqual(findings, ['wav', 'aiff', 'flac', 'mp3'].map(extension => [extension, []]));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('bounded tokenizer preserves WAV, AIFF, MP3 and FLAC metadata and embedded artwork', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'letitsync-valid-metadata-'));
  try {
    const pcm = Buffer.alloc(16000), fmt = Buffer.alloc(16);
    fmt.writeUInt16LE(1); fmt.writeUInt16LE(1, 2); fmt.writeUInt32LE(8000, 4); fmt.writeUInt32LE(16000, 8); fmt.writeUInt16LE(2, 12); fmt.writeUInt16LE(16, 14);
    const chunk = (name: string, payload: Buffer, bigEndian = false) => {
      const header = Buffer.alloc(8); header.write(name); bigEndian ? header.writeUInt32BE(payload.length, 4) : header.writeUInt32LE(payload.length, 4);
      return Buffer.concat([header, payload, ...(payload.length % 2 ? [Buffer.alloc(1)] : [])]);
    };
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const picture = Buffer.concat([Buffer.from('\x00image/png\x00\x03\x00', 'latin1'), png]);
    const frame = Buffer.alloc(10); frame.write('APIC'); frame.writeUInt32BE(picture.length, 4);
    const tag = Buffer.alloc(10); tag.write('ID3'); tag[3] = 3; tag[9] = frame.length + picture.length;
    const waveBody = Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', fmt), chunk('ID3 ', Buffer.concat([tag, frame, picture])), chunk('data', pcm)]);
    const waveHeader = Buffer.alloc(8); waveHeader.write('RIFF'); waveHeader.writeUInt32LE(waveBody.length, 4);
    const common = Buffer.alloc(18); common.writeUInt16BE(1); common.writeUInt32BE(8000, 2); common.writeUInt16BE(16, 6);
    common.writeUInt16BE(0x400b, 8); common.writeBigUInt64BE(0xfa00000000000000n, 10);
    const aiffBody = Buffer.concat([Buffer.from('AIFF'), chunk('COMM', common, true), chunk('SSND', Buffer.concat([Buffer.alloc(8), pcm]), true)]);
    const aiffHeader = Buffer.alloc(8); aiffHeader.write('FORM'); aiffHeader.writeUInt32BE(aiffBody.length, 4);
    const mp3 = Buffer.alloc(417 * 40); for (let at = 0; at < mp3.length; at += 417) mp3.writeUInt32BE(0xfffb9000, at);
    const stream = Buffer.alloc(34); stream.writeUInt16BE(4096); stream.writeUInt16BE(4096, 2); stream.writeBigUInt64BE((44100n << 44n) | (15n << 36n) | 44100n, 10);
    const formats = [
      ['wav', Buffer.concat([waveHeader, waveBody])], ['aiff', Buffer.concat([aiffHeader, aiffBody])],
      ['mp3', mp3], ['flac', Buffer.concat([Buffer.from('664c614380000022', 'hex'), stream])]
    ] as const;
    for (const [extension, bytes] of formats) {
      const path = join(root, `valid.${extension}`); await writeFile(path, bytes);
      const worker = new Worker(new URL('../dist/server/metadata-worker.js', import.meta.url), { workerData: { path }, execArgv: [] });
      const result = once(worker, 'message'), exited = once(worker, 'exit');
      const [metadata] = await result; assert.equal((await exited)[0], 0);
      assert.equal(metadata.error, undefined, extension); assert.ok(metadata.duration > .9 && metadata.duration < 1.1, extension);
      if (extension === 'wav') { assert.equal(metadata.art.mime, 'image/png'); assert.deepEqual(Buffer.from(metadata.art.data), png); }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('metadata success and cancellation release worker resources before returning', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'letitsync-worker-exit-'));
  try {
    const path = join(root, 'valid.wav');
    const wav = Buffer.alloc(16044); wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16000, 40);
    await writeFile(path, wav);
    const runner = join(root, 'worker-lifecycle.mjs');
    await writeFile(runner, `import assert from 'node:assert/strict';
      import {readMetadata} from ${JSON.stringify(new URL('../dist/server/metadata.js', import.meta.url).href)};
      const workers=[]; process.on('worker',worker=>workers.push(worker));
      const metadata=await readMetadata(${JSON.stringify(path)},new AbortController().signal);
      assert.equal(metadata.duration,1); assert.equal(workers.length,1); assert.equal(workers[0].threadId,-1);
      const abort=new AbortController(); abort.abort();
      await assert.rejects(readMetadata(${JSON.stringify(path)},abort.signal),/Upload cancelled/);
      assert.equal(workers.length,2); assert.ok(workers.every(worker=>worker.threadId===-1));
      console.log('Parser workers exited before upload slots are released');`);
    const child = spawn(process.execPath, [runner], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { output += data; });
    assert.equal((await once(child, 'exit'))[0], 0, output);
    assert.match(output, /Parser workers exited/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
