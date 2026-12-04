import { TursoB2 } from './turso-b2.js';
import { DatabaseSync } from 'node:sqlite';
import { createReadStream, mkdirSync, existsSync } from 'node:fs';
import { stat, unlink, readdir, lstat } from 'node:fs/promises';
import { resolve, join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { safeFilename, limits } from './security.js';
import type { Track, Timeline } from '../shared/protocol.js';
import type { ShuffleData } from './shuffle.js';

export interface StoredTrack extends Track { filename: string; artworkFilename: string | null; artworkBytes?: number }
export interface StoredMember { id: string; name: string; tokenHash: string; expiresAt?: number }
export interface StoredRoom {
  code: string; title: string; tracks: StoredTrack[]; timeline: Timeline;
  shuffle: ShuffleData; members: StoredMember[]; updatedAt: number;
  pendingDeletes?: { filename: string; bytes: number }[];
}
export function validateRoom(room: StoredRoom): void {
  const uuid = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
  const text = (value: unknown, size: number) => typeof value === 'string' && value.length <= size;
  const numeric = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const invalid = () => { throw new Error('Invalid saved room data; restore a valid backup before starting.'); };
  if (!room || !/^[A-Z0-9]{3,8}$/.test(room.code) || !text(room.title, 200) || !Array.isArray(room.tracks) || room.tracks.length > 500 || !Array.isArray(room.members) || room.members.length > 500 || !room.shuffle || !room.timeline) invalid();
  const ids = new Set<string>();
  for (const track of room.tracks) {
    safeFilename(track.filename); if (track.artworkFilename) safeFilename(track.artworkFilename);
    if (!uuid(track.id) || ids.has(track.id) || !track.filename.startsWith(track.id + '.') || (track.artworkFilename && !track.artworkFilename.startsWith(track.id + '.'))
      || !numeric(track.bytes) || !numeric(track.duration) || track.duration === 0 || (track.artworkBytes !== undefined && !numeric(track.artworkBytes))
      || !text(track.title, 2000) || !text(track.artist, 2000) || !text(track.album, 2000) || !text(track.uploadedBy, 32)
      || !/^audio\/[a-z0-9.+-]+$/.test(track.mime)) invalid();
    ids.add(track.id);
    track.title = track.title.slice(0, 200); track.artist = track.artist.slice(0, 200); track.album = track.album.slice(0, 200);
    // Use only authenticated room artwork routes, including after a legacy migration.
    track.artwork = track.artworkFilename ? `/media/${room.code}/artwork/${track.id}` : null;
  }
  const t = room.timeline, q = room.shuffle;
  if (!Number.isSafeInteger(t.version) || t.version < 0 || !numeric(t.position) || !numeric(t.anchorTime)
    || (t.pauseAt !== null && !numeric(t.pauseAt)) || !['idle', 'paused', 'preparing', 'playing'].includes(t.status)
    || (t.trackId !== null && !ids.has(t.trackId)) || typeof q.enabled !== 'boolean'
    || !Number.isInteger(q.cursor) || q.cursor < -1 || !Array.isArray(q.history) || q.cursor >= q.history.length) invalid();
  for (const list of [q.history, q.pool, q.played, q.excluded || [], q.reserve || []]) if (!Array.isArray(list) || list.some(id => !ids.has(id))) invalid();
  if ([q.pool, q.played, q.excluded || [], q.reserve || []].some(list => list.length > 500)) invalid();
  for (const member of room.members) if (!uuid(member.id) || !text(member.name, 32) || !/^[a-f0-9]{64}$/.test(member.tokenHash) || (member.expiresAt !== undefined && !numeric(member.expiresAt))) invalid();
  if (room.pendingDeletes !== undefined && (!Array.isArray(room.pendingDeletes) || room.pendingDeletes.length > limits.tracks)) invalid();
  for (const file of room.pendingDeletes || []) { safeFilename(file.filename); if (!numeric(file.bytes)) invalid(); }
}
/** One process owns room state. Cloud writes never run on the playback clock. */
export class Storage {
  readonly root = resolve(process.env.DATA_DIR || (['supabase', 'turso-b2'].includes(process.env.STORAGE_BACKEND || '') ? process.env.TMP_DIR || join(tmpdir(), 'letitsync') : 'data'));
  readonly uploads = resolve(this.root, 'audio');
  readonly cloud = ['supabase', 'turso-b2'].includes(process.env.STORAGE_BACKEND || '');
  private provider?: TursoB2;
  get mediaOrigin(): string { return this.provider?.mediaOrigin || this.url; }
  private db?: DatabaseSync;
  private url = '';
  private key = '';
  private bucket = process.env.SUPABASE_BUCKET || 'letitsync-audio';
  private loaded: StoredRoom[] = [];
  private latest = new Map<string, StoredRoom>();
  private dirty = new Map<string, string>();
  private draining: Promise<void> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private reservedBytes = 0;
  private reservedTracks = 0;
  private closing = false;
  healthy = true;
  private libraryLimit = Number(process.env.MAX_LIBRARY_MB || (process.env.STORAGE_BACKEND === 'supabase' ? 800 : 4096)) * 1024 * 1024;

  private constructor() {
    const backend = process.env.STORAGE_BACKEND || 'local';
    if (!['local', 'supabase', 'turso-b2'].includes(backend)) throw new Error('STORAGE_BACKEND must be local, supabase or turso-b2.');
    if (process.env.NODE_ENV === 'production' && backend === 'local' && (process.env.LOCAL_STORAGE_PERSISTENT !== 'true' || !process.env.DATA_DIR || !isAbsolute(process.env.DATA_DIR))) throw new Error('Production local storage requires an absolute DATA_DIR on a persistent volume and LOCAL_STORAGE_PERSISTENT=true. Use supabase for ephemeral containers.');
    if (!(this.libraryLimit > 0) || !Number.isFinite(this.libraryLimit) || this.libraryLimit > 1024 ** 4) throw new Error('MAX_LIBRARY_MB must be a finite positive limit below 1 TiB.');
    try { mkdirSync(this.uploads, { recursive: true, mode: 0o700 }); } catch { throw new Error('DATA_DIR/TMP_DIR must be writable by the server user.'); }
    if (backend === 'turso-b2') {
      this.provider = new TursoB2();
    } else if (this.cloud) {
      this.url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
      this.key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
      if (!this.url || !this.key) throw new Error('Supabase requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on the server.');
      if (!this.key.startsWith('sb_secret_')) {
        try {
          const claims = JSON.parse(Buffer.from(this.key.split('.')[1], 'base64url').toString());
          if (claims.role !== 'service_role') throw new Error();
        } catch { throw new Error('Use a Supabase secret key (sb_secret_) or a legacy service_role key, not an anon/publishable key.'); }
      }
      let endpoint: URL;
      try { endpoint = new URL(this.url); } catch { throw new Error('SUPABASE_URL must be a valid hosted HTTPS project root URL.'); }
      if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.supabase.co') || endpoint.username || endpoint.password || endpoint.port || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) throw new Error('SUPABASE_URL must be a hosted HTTPS Supabase project root URL.');
      if (!/^[a-z0-9_-]+$/.test(this.bucket)) throw new Error('SUPABASE_BUCKET must contain lowercase letters, numbers, underscores or hyphens.');
    } else {
      this.db = new DatabaseSync(resolve(this.root, 'letitsync.sqlite'));
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, data TEXT NOT NULL)');
      const oldFile = resolve(this.root, ['blast', 'loop.sqlite'].join(''));
      if (existsSync(oldFile) && !this.db.prepare('SELECT code FROM rooms LIMIT 1').get()) {
        const legacy = new DatabaseSync(oldFile, { readOnly: true });
        try { for (const row of legacy.prepare('SELECT code, data FROM rooms').all() as { code: string; data: string }[]) this.db.prepare('INSERT OR IGNORE INTO rooms(code, data) VALUES (?, ?)').run(row.code, row.data); }
        finally { legacy.close(); }
      }
    }
  }

  static async open(): Promise<Storage> {
    const storage = new Storage();
    try {
    if ((await lstat(storage.uploads)).isSymbolicLink()) throw new Error('Storage upload directory cannot be a symlink.');
    if (storage.provider) {
      await storage.provider.open();
      let after = '';
      for (;;) {
        const rows = await storage.provider.rooms(after);
        for (const row of rows) {
          const room: StoredRoom = JSON.parse(row.data);
          if (room.code !== row.code) throw new Error('Saved room key does not match the snapshot.');
          storage.loaded.push(room);
        }
        if (storage.loaded.length > limits.rooms) throw new Error('Saved rooms exceed MAX_ROOMS.');
        if (rows.length < 25) break;
        after = rows[rows.length - 1].code;
      }
    } else if (storage.cloud) {
      // Paginate: REST result caps must not discard older rooms on restart.
      for (let offset = 0; ; offset += 25) {
        const response = await storage.request(`/rest/v1/letitsync_rooms?select=data&order=code.asc&limit=25&offset=${offset}`);
        const rows = await storage.json(response, 32 * 1024 * 1024) as { data: StoredRoom }[];
        if (!Array.isArray(rows) || rows.length > 25 || rows.some(row => !row || !row.data)) throw new Error('Invalid provider room response.');
        storage.loaded.push(...rows.map(row => row.data));
        if (storage.loaded.length > limits.rooms) throw new Error('Saved rooms exceed MAX_ROOMS; increase it before starting.');
        if (rows.length < 25) break;
      }
      const response = await storage.request(`/storage/v1/bucket/${storage.bucket}`);
      const bucket = await storage.json(response, 65_536) as { public: boolean; file_size_limit: number | null };
      if (bucket.public !== false) throw new Error('The LetItSync Supabase bucket must be private.');
      const maxBytes = Number(process.env.MAX_UPLOAD_MB || 25) * 1024 * 1024;
      if (bucket.file_size_limit && bucket.file_size_limit < maxBytes) throw new Error('The bucket file limit is smaller than MAX_UPLOAD_MB.');
    } else {
      storage.loaded = (storage.db!.prepare('SELECT data FROM rooms').all() as { data: string }[]).map(row => JSON.parse(row.data));
    }
    if (storage.loaded.length > limits.rooms) throw new Error('Saved rooms exceed MAX_ROOMS.');
    const objects = new Set<string>();
    for (const room of storage.loaded) {
      validateRoom(room);
      for (const track of room.tracks) for (const filename of [track.filename, track.artworkFilename].filter(Boolean) as string[]) {
        if (objects.has(filename)) throw new Error('Saved rooms must not share storage objects.');
        objects.add(filename);
      }
      storage.latest.set(room.code, room);
    }
    for (const room of storage.loaded) for (const file of room.pendingDeletes || []) if (objects.has(file.filename)) throw new Error('A pending deletion must not reference library audio.');
    // Staging files from a interrupted process are never kept indefinitely.
    const referenced = new Set(storage.loaded.flatMap(room => room.tracks.flatMap(track => [track.filename, ...(track.artworkFilename ? [track.artworkFilename] : [])])));
    for (const filename of await readdir(storage.uploads)) {
      try { safeFilename(filename); } catch { continue; }
      const info = await lstat(storage.localPath(filename));
      if (info.isSymbolicLink()) throw new Error('Storage directory must not contain symlinks.');
      if (storage.cloud || !referenced.has(filename)) await storage.discardTemporary(filename);
    }
    return storage;
    } catch (error) { storage.db?.close(); storage.provider?.close(); throw error; }
  }

  load(): StoredRoom[] { return this.loaded; }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('apikey', this.key);
    // Secret API keys are not JWTs. The hosted gateway derives server privileges from apikey.
    if (!this.key.startsWith('sb_secret_')) headers.set('Authorization', `Bearer ${this.key}`);
    const deadline = AbortSignal.timeout(20_000);
    const response = await fetch(this.url + path, { ...init, headers, redirect: 'error', signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
    if (!response.ok) {
      // Provider bodies and signed URLs can contain sensitive details.
      await response.body?.cancel();
      throw new Error(`Supabase request failed (${response.status}). Check project availability, credentials, schema and storage limits.`);
    }
    return response;
  }

  private async json(response: Response, maxBytes: number): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Empty provider JSON response.');
    const chunks: Uint8Array[] = []; let bytes = 0;
    try {
      const declared = Number(response.headers.get('content-length'));
      if (declared > maxBytes) throw new Error('Provider JSON response exceeds its size limit.');
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) throw new Error('Provider JSON response exceeds its size limit.');
        chunks.push(value);
      }
      try { return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')); }
      catch { throw new Error('Invalid provider JSON response.'); }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }

  save(room: StoredRoom): void {
    const snapshot = JSON.stringify(room);
    if (!this.cloud) {
      try { this.db!.prepare('INSERT INTO rooms (code, data) VALUES (?, ?) ON CONFLICT(code) DO UPDATE SET data=excluded.data').run(room.code, snapshot); this.healthy = true; }
      catch { this.healthy = false; throw new Error('Room storage is unavailable.'); }
      this.latest.set(room.code, JSON.parse(snapshot));
      return;
    }
    this.latest.set(room.code, JSON.parse(snapshot));
    this.dirty.set(room.code, snapshot);
    if (!this.retry) void this.flush().catch(() => {});
  }

  async flush(): Promise<void> {
    if (!this.cloud) return;
    if (this.draining) { await this.draining; if (this.dirty.size) return this.flush(); return; }
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    this.draining = (async () => {
      while (this.dirty.size) {
        const batch = [...this.dirty].slice(0, 25);
        if (this.provider) await this.provider.save(batch);
        else {
          const response = await this.request('/rest/v1/letitsync_rooms?on_conflict=code', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify(batch.map(([code, data]) => ({ code, data: JSON.parse(data) })))
          });
          await response.body?.cancel();
        }
        for (const [code, snapshot] of batch) if (this.dirty.get(code) === snapshot) this.dirty.delete(code);
      }
      this.healthy = true;
    })();
    try { await this.draining; }
    catch (error) {
      this.healthy = false;
      console.error('Room persistence unavailable; pending checkpoints will be retried.');
      if (!this.closing && !this.retry) this.retry = setTimeout(() => { this.retry = null; void this.flush().catch(() => {}); }, 5000);
      throw error;
    } finally { this.draining = null; }
  }

  reserve(bytes: number, objects = 1): () => void {
    if (!Number.isFinite(bytes) || bytes <= 0) throw new Error('Invalid upload size.');
    if (!Number.isInteger(objects) || objects < 1 || objects > 2) throw new Error('Invalid upload object count.');
    if ([...this.latest.values()].reduce((sum, room) => sum + room.tracks.reduce((count, track) => count + 1 + Number(!!track.artworkFilename), 0) + (room.pendingDeletes?.length || 0), 0) + this.reservedTracks + objects > limits.tracks) throw new Error('The server track/object limit has been reached.');
    const used = [...this.latest.values()].reduce((sum, room) => sum + room.tracks.reduce((s, track) => s + track.bytes + (track.artworkBytes || 0), 0)
      + (room.pendingDeletes || []).reduce((s, file) => s + file.bytes, 0), 0);
    if (used + this.reservedBytes + bytes > this.libraryLimit) throw new Error('The shared server music storage is full.');
    this.reservedBytes += bytes;
    this.reservedTracks += objects;
    let released = false;
    return () => { if (!released) { released = true; this.reservedBytes -= bytes; this.reservedTracks -= objects; } };
  }
  assertMemberCapacity(): void {
    const at = Date.now();
    const count = [...this.latest.values()].reduce((sum, room) => sum + room.members.filter(member => !member.expiresAt || member.expiresAt > at).length, 0);
    if (count >= limits.members) throw new Error('Server participant capacity reached. Try again later.');
  }

  async putFile(filename: string, mime: string, signal?: AbortSignal): Promise<void> {
    safeFilename(filename);
    if (!this.cloud) return;
    const path = this.localPath(filename);
    if (this.provider) return this.provider.put(filename, path, mime, signal);
    const { size } = await stat(path);
    const stream = createReadStream(path);
    try {
      const init = { method: 'POST', headers: { 'Content-Type': mime, 'Content-Length': String(size), 'Cache-Control': 'private, no-store, max-age=0', 'x-upsert': 'false' },
        body: stream as unknown as BodyInit, duplex: 'half', signal };
      const response = await this.request(`/storage/v1/object/${this.bucket}/${encodeURIComponent(filename)}`, init);
      await response.body?.cancel();
    } finally { stream.destroy(); }
  }

  async removeFile(filename: string): Promise<void> {
    safeFilename(filename);
    try { if (this.provider) await this.provider.remove(filename);
    else if (this.cloud) {
      const response = await this.request(`/storage/v1/object/${this.bucket}`, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: [filename] })
      });
      await response.body?.cancel();
    } } finally { await this.discardTemporary(filename); }
  }

  localPath(filename: string): string { return resolve(this.uploads, safeFilename(filename)); }
  async discardTemporary(filename: string): Promise<void> { await unlink(this.localPath(filename)).catch(error => { if (error.code !== 'ENOENT') throw new Error('Could not remove temporary audio.'); }); }

  async signedUrl(filename: string): Promise<string> {
    safeFilename(filename);
    if (this.provider) return this.provider.download(filename);
    const response = await this.request(`/storage/v1/object/sign/${this.bucket}/${encodeURIComponent(filename)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 300 })
    });
    const data = await this.json(response, 65_536) as { signedURL?: string };
    if (!data.signedURL?.startsWith(`/object/sign/${this.bucket}/${encodeURIComponent(filename)}?`) || /[\r\n\\]/.test(data.signedURL)) throw new Error('Supabase did not return a valid download URL.');
    return this.url + '/storage/v1' + data.signedURL;
  }

  async close(): Promise<void> {
    this.closing = true;
    try { await this.flush(); } finally {
      if (this.retry) clearTimeout(this.retry);
      this.db?.close();
      this.provider?.close();
    }
  }
}
