import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { safeFilename, limits } from './security.js';
import { validateRoom, type StoredRoom } from './storage.js';
import { TursoB2 } from './turso-b2.js';

async function checksum(chunks: AsyncIterable<Uint8Array>) {
  const hash = createHash('sha256');
  for await (const chunk of chunks) hash.update(chunk);
  return hash.digest('hex');
}

async function run() {
  const [root, flag, ...extra] = process.argv.slice(2);
  if (!root || extra.length || (flag && flag !== '--apply')) throw Error('Usage: node dist/server/import-library.js BACKUP_DIR [--apply]');
  const rows: unknown = JSON.parse(await readFile(resolve(root,'rooms.json'), 'utf8'));
  if (!Array.isArray(rows) || rows.length > limits.rooms) throw Error('Expected a room array within MAX_ROOMS.');
  const rooms = rows.map(row => {
    const data = row?.data ?? row;
    const room: StoredRoom = typeof data === 'string' ? JSON.parse(data) : data;
    validateRoom(room);
    if (row !== room && row.code !== undefined && row.code !== room.code) throw Error('Room key mismatch.');
    // Pending deletes refer to the old bucket, and should not execute in the new one.
    return { ...room, pendingDeletes: [] };
  });
  if (new Set(rooms.map(room => room.code)).size !== rooms.length) throw Error('Duplicate room codes.');
  const files = new Map<string, { path: string; mime: string; size: number; sha: string }>();
  async function add(name: string, mime: string, expected?: number) {
    safeFilename(name);
    if (files.has(name)) throw Error('Duplicate referenced object.');
    const path = resolve(root,'audio',name);
    const info = await lstat(path);
    if (!info.isFile() || !info.size || (expected !== undefined && expected !== info.size)) throw Error('Exported file does not match its room record.');
    files.set(name,{ path,mime,size:info.size,sha:await checksum(createReadStream(path)) });
  }
  for(const room of rooms) for(const track of room.tracks) {
    await add(track.filename,track.mime,track.bytes);
    if(track.artworkFilename) {
      const ext=track.artworkFilename.split('.').at(-1);
      const mime = ext==='jpg'||ext==='jpeg'?'image/jpeg':ext==='png'?'image/png':ext==='webp'?'image/webp':null;
      if(!mime) throw Error('Unsupported exported artwork format.');
      await add(track.artworkFilename,mime,track.artworkBytes);
    }
  }
  const total = [...files.values()].reduce((sum, file) => sum + file.size, 0);
  const budget = Number(process.env.MAX_LIBRARY_MB || 4096) * 1024 ** 2;
  if (files.size > limits.tracks || !Number.isFinite(budget) || total > budget) throw Error('Export exceeds the configured library limit.');
  console.log(`Validated ${rooms.length} rooms and ${files.size} objects (${total} bytes).`);
  if (flag !== '--apply') return;
  if (!rooms.length) throw Error('Refusing to import an empty room export.');
  const target = new TursoB2();
  try {
    await target.open();
    const snapshots: [string, string][] = rooms.map(room => [room.code, JSON.stringify(room)]);
    for (let i = 0; i < snapshots.length; i += 25) {
      await target.assertRoomCodesAvailable(snapshots.slice(i, i + 25).map(([code]) => code));
    }
    for (const [name,file] of files) {
      if (!await target.hasObject(name)) await target.put(name,file.path,file.mime);
      const response=await fetch(await target.download(name),{redirect:'error',signal:AbortSignal.timeout(120_000)});
      if(!response.ok||!response.body)throw Error('Could not verify uploaded object.');
      const stream=response.body as unknown as AsyncIterable<Uint8Array>;
      if(await checksum(stream)!==file.sha)throw Error('Uploaded object checksum mismatch.');
    }
    await target.importRooms(snapshots);
    console.log('All files verified and room records imported.');
  } finally { target.close(); }
}

run().catch(error=>{
  console.error(error instanceof Error && !('endpoint' in error) && !('$metadata' in error) ? error.message : 'Provider operation failed. Check target credentials and bucket access.');
  process.exitCode=1;
});
