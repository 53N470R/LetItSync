import express, { type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import { WebSocketServer, type WebSocket } from 'ws';
import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { resolve, extname, basename } from 'node:path';
import { writeFile, stat, open } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { envNumber, limits, configuredOrigin, proxyTrust, requestAllowed, FixedWindowLimiter, validateMessage, clientAddress, PublicError, validRange, invitationCode } from './security.js';
import { audioExtensions, validateAudioHeader } from './media-validation.js';
import { readMetadata } from './metadata.js';
import { now } from './clock.js';
import { Storage, type StoredTrack } from './storage.js';
import { Rooms, send, type Room } from './rooms.js';

const dev = process.argv.includes('--dev');
if (dev && process.env.NODE_ENV === 'production') throw new Error('Development server is forbidden in production.');
if (process.env.NODE_ENV && !['production', 'development', 'test'].includes(process.env.NODE_ENV)) throw new Error('NODE_ENV must be production, development or test.');
if (process.env.NODE_ENV === 'production' && !process.env.STORAGE_BACKEND) throw new Error('Choose STORAGE_BACKEND explicitly for production.');
const port = envNumber('PORT', 3000, 1, 65535);
const siteOrigin = configuredOrigin(port);
let shuttingDown = false;
const origins = new Set([siteOrigin]);
if (process.env.NODE_ENV !== 'production') origins.add(`http://127.0.0.1:${port}`);
const entry = dev ? '' : readFileSync(resolve('dist/client/index.html'), 'utf8').replaceAll('__PUBLIC_URL__', siteOrigin);
const structuredData = entry.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1];
const seoHash = structuredData ? ` 'sha256-${createHash('sha256').update(structuredData).digest('base64')}'` : '';
const storage = await Storage.open();
const rooms = new Rooms(storage);
await storage.flush();
const cleaningRooms = new Set<string>();
async function cleanupDeletedFiles(room: Room): Promise<void> {
  if (!room.stored.pendingDeletes?.length || cleaningRooms.has(room.stored.code)) return;
  cleaningRooms.add(room.stored.code);
  try {
    // Persist removal before deleting audio, including after a failed local write.
    room.persist(); await storage.flush();
    for (const file of [...(room.stored.pendingDeletes || [])]) {
      await storage.removeFile(file.filename);
      room.stored.pendingDeletes = room.stored.pendingDeletes?.filter(pending => pending.filename !== file.filename);
      room.persist(); await storage.flush();
    }
  } catch { console.error('Deleted music cleanup is pending; it will be retried.'); }
  finally { cleaningRooms.delete(room.stored.code); }
}
for (const room of rooms.all.values()) void cleanupDeletedFiles(room);
const app = express();
const server = createServer({ maxHeaderSize: 16_384 }, app);
server.headersTimeout = 15_000; server.requestTimeout = limits.uploadSeconds * 1000; server.keepAliveTimeout = 5000;
server.maxHeadersCount = 100;
server.maxRequestsPerSocket = 1000;
server.maxConnections = limits.connections * 2;
const maxFileMB = envNumber('MAX_UPLOAD_MB', storage.cloud ? 25 : 100, 1, 100);
const maxFileBytes = maxFileMB * 1024 * 1024;
const maxRoomBytes = envNumber('MAX_ROOM_MB', storage.cloud ? 200 : 2048, 1, 1_048_576) * 1024 * 1024;
if (!(maxFileBytes > 0) || !Number.isFinite(maxFileBytes) || !(maxRoomBytes > 0) || !Number.isFinite(maxRoomBytes)) throw new Error('Upload and room limits must be positive finite numbers.');
if (storage.cloud && maxFileMB > 50) throw new Error('Supabase Free supports a maximum of 50 MB per file.');
const allowed = audioExtensions;
app.set('trust proxy', proxyTrust());
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'microphone=(), camera=()');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'self'",
    `script-src 'self'${seoHash}${dev ? " 'unsafe-inline'" : ''}`, "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com", "img-src 'self' blob: data:", "media-src 'self' blob:",
    `connect-src 'self' ${siteOrigin.replace(/^http/, 'ws')}${dev ? ' ws: http:' : ''}${storage.cloud ? ' ' + new URL(process.env.SUPABASE_URL!).origin : ''}`,
    "worker-src 'self' blob:", "manifest-src 'self'"
  ].join('; '));
  if (process.env.NODE_ENV === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  if (shuttingDown && !['/health', '/healthz', '/readyz'].includes(req.path)) { res.setHeader('Connection', 'close'); res.status(503).json({ error: 'Server restarting. Try again shortly.' }); return; }
  next();
});
app.use((req, res, next) => {
  if (['/health', '/healthz', '/readyz'].includes(req.path) && ['GET', 'HEAD'].includes(req.method) && !req.headers.origin) {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Robots-Tag', 'noindex, nofollow'); next(); return;
  }
  if (!requestAllowed(req.headers.host, req.headers.origin, origins)) { res.status(403).json({ error: 'Request origin or host is not allowed.' }); return; }
  if (req.originalUrl.length > 2048) { res.sendStatus(414); return; }
  const path = req.path.toLowerCase();
  if (path.startsWith('/api') || path.startsWith('/media') || req.query.room !== undefined || req.originalUrl.includes('?')) {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  }
  if (['POST', 'DELETE', 'PUT', 'PATCH'].includes(req.method) && req.headers['sec-fetch-site'] === 'cross-site') { res.sendStatus(403); return; }
  next();
});
// Bound anonymous room creation/joining without limiting audio streaming.
const requests = new FixedWindowLimiter(80, 60_000);
const joins = new FixedWindowLimiter(20, 60_000);
const globalJoins = new FixedWindowLimiter(400, 60_000);
const reads = new FixedWindowLimiter(600, 60_000);
app.use('/api', (req, res, next) => {
  const key = req.ip || 'unknown';
  // Express routes are case-insensitive and accept one trailing slash.
  const path = req.path.toLowerCase().replace(/\/$/, '');
  const invitation = req.method === 'POST' && (path === '/rooms' || path.endsWith('/join'));
  const allowed = invitation ? joins.take(key) && globalJoins.take('all') : ['POST', 'DELETE'].includes(req.method) ? requests.take(key) : reads.take(key);
  if (!allowed) { res.setHeader('Retry-After', '60'); res.status(429).json({ error: 'Too many requests. Try again in a minute.' }); return; }
  next();
});
app.use((req, _res, next) => {
  if (req.is('application/json')) {
    const deadline = setTimeout(() => req.destroy(), 10_000);
    req.once('end', () => clearTimeout(deadline)); req.once('close', () => clearTimeout(deadline));
  }
  next();
});
app.use(express.json({ limit: '32kb', strict: true }));
const cleanName = (value: unknown): string => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 32 || /[\x00-\x1f\x7f]/.test(value)) throw new PublicError('Enter a name between 1 and 32 characters.');
  return value.trim();
};
const token = (req: Request) => /^Bearer [A-Za-z0-9_-]{43}$/i.test(req.headers.authorization || '') ? req.headers.authorization!.slice(7) : '';
function requireRoom(req: Request, res: Response, next: NextFunction): void {
  const room = rooms.get(String(req.params.code));
  const member = room?.authenticate(token(req));
  if (!room || !member) { res.status(401).json({ error: 'Join this room before accessing its library.' }); return; }
  res.locals.room = room; res.locals.member = member; next();
}
app.get(['/health', '/healthz'], (_req, res) => res.json({ ok: true, app: 'LetItSync' }));
app.get('/readyz', (_req, res) => res.status(storage.healthy && !shuttingDown ? 200 : 503).json({ ok: storage.healthy && !shuttingDown, app: 'LetItSync' }));
app.post('/api/rooms', async (req, res) => {
  try {
    const name = cleanName(req.body?.name);
    const custom = invitationCode(req.body.code, true);
    const title = req.body.title ?? '';
    if (typeof title !== 'string' || title.length > 60 || /[\x00-\x1f\x7f]/.test(title)) throw new PublicError('Room names contain at most 60 characters.');
    const session = rooms.create(name, custom, title);
    await storage.flush();
    res.status(201).json(session);
  } catch (e) { res.status(e instanceof PublicError ? 400 : 503).json({ error: e instanceof PublicError ? e.message : 'Room storage is temporarily unavailable. Try again later.' }); }
});
app.post('/api/rooms/:code/join', async (req, res) => {
  try {
    const code = invitationCode(req.params.code);
    const room = rooms.get(code);
    if (!room) { res.status(404).json({ error: 'Room not found. Double-check your code.' }); return; }
    const session = room.member(cleanName(req.body?.name));
    await storage.flush();
    res.json(session);
  } catch (e) { res.status(e instanceof PublicError ? 400 : 503).json({ error: e instanceof PublicError ? e.message : 'Room storage is temporarily unavailable. Try again later.' }); }
});
app.get('/api/rooms/:code', requireRoom, (_req, res) => res.json((res.locals.room as Room).snapshot()));
app.delete('/api/rooms/:code/tracks', requireRoom, async (req, res) => {
  const room = res.locals.room as Room;
  if (roomUploadLocks.has(room.stored.code)) { res.status(409).json({ error: 'Wait for this room’s upload to finish before deleting songs.' }); return; }
  const ids = req.body?.trackIds;
  if (req.body?.confirmation !== 'delete-all' || !Array.isArray(ids) || ids.length > 500 || ids.some(id => typeof id !== 'string')) {
    res.status(400).json({ error: 'Confirm the songs to delete before removing the whole library.' }); return;
  }
  const confirmed = new Set(ids);
  if (confirmed.size !== ids.length || ids.length !== room.tracks.length || !room.ids.every(id => confirmed.has(id))) {
    res.status(409).json({ error: 'The library changed while you confirmed. Review it and try again.' }); return;
  }
  const removed = room.removeAllTracks();
  try {
    await storage.flush();
    // Large libraries use the durable background cleanup instead of holding the HTTP request open.
    void cleanupDeletedFiles(room);
    res.json({ removed });
  } catch { res.status(503).json({ error: 'Removal is pending while room storage reconnects. The room will update automatically.' }); }
});
app.delete('/api/rooms/:code/tracks/:id', requireRoom, async (req, res) => {
  const room = res.locals.room as Room;
  if (roomUploadLocks.has(room.stored.code)) { res.status(409).json({ error: 'Wait for this room’s upload to finish before deleting songs.' }); return; }
  if (!room.tracks.some(track => track.id === req.params.id)) { res.status(404).json({ error: 'This song has already been removed.' }); return; }
  room.removeTrack(String(req.params.id));
  try {
    await storage.flush(); await cleanupDeletedFiles(room);
    res.json({ removed: true });
  } catch { res.status(503).json({ error: 'Removal is pending while room storage reconnects. The room will update automatically.' }); }
});

let activeUploads = 0;
const uploadsByIP = new Map<string, number>();
const uploadJobs = new Set<{ abort: AbortController; request: Request; done: Promise<void> }>();
const roomUploadLocks = new Set<string>();
const upload = multer({
  storage: multer.diskStorage({ destination: storage.uploads, filename: (_req, file, cb) => cb(null, randomUUID() + extname(file.originalname).toLowerCase()) }),
  limits: { files: 20, fileSize: maxFileBytes, fields: 0, parts: 20, fieldNameSize: 100, headerPairs: 50 },
  fileFilter: (_req, file, cb) => allowed.has(extname(file.originalname).toLowerCase()) ? cb(null, true) : cb(new PublicError('Choose audio files such as MP3, M4A, WAV, OGG or FLAC.'))
}).array('audio', 20);
app.post('/api/rooms/:code/tracks', requireRoom, (req, res, next) => {
  const room = res.locals.room as Room;
  const ip = req.ip || 'unknown';
  if (room.tracks.length >= 500 || room.tracks.reduce((s, t) => s + t.bytes + (t.artworkBytes || 0), 0) >= maxRoomBytes) { res.status(413).json({ error: 'The room library is full.' }); return; }
  if (activeUploads >= limits.uploads || roomUploadLocks.has(room.stored.code) || (uploadsByIP.get(ip) || 0) >= limits.uploadsPerIP) { res.status(429).json({ error: 'Other music uploads are processing. Try again shortly.' }); return; }
  const length = Number(req.headers['content-length']);
  const cap = Math.min(limits.batchMB * 1024 * 1024, Math.max(0, maxRoomBytes - room.tracks.reduce((s, t) => s + t.bytes + (t.artworkBytes || 0), 0))) + 128 * 1024;
  if (Number.isFinite(length) && length > cap) { res.status(413).json({ error: 'Upload batch exceeds the remaining storage limit.' }); return; }
  activeUploads++;
  uploadsByIP.set(ip, (uploadsByIP.get(ip) || 0) + 1);
  roomUploadLocks.add(room.stored.code);
  const abort = new AbortController(); res.locals.uploadSignal = abort.signal;
  let complete!: () => void;
  const job = { abort, request: req, done: new Promise<void>(resolve => { complete = resolve; }) }; uploadJobs.add(job);
  let finished = false;
  const release = () => { if (!finished) { finished = true; activeUploads--; roomUploadLocks.delete(room.stored.code); clearTimeout(timeout); const count = (uploadsByIP.get(ip) || 1) - 1; if (count) uploadsByIP.set(ip, count); else uploadsByIP.delete(ip); uploadJobs.delete(job); complete(); } };
  const timeout = setTimeout(() => { abort.abort(); req.destroy(); }, limits.uploadSeconds * 1000);
  let total = 0;
  req.on('data', chunk => { total += chunk.length; if (total > cap) { abort.abort(); req.destroy(); } });
  req.once('aborted', () => abort.abort());
  res.once('close', () => { if (!res.writableFinished) abort.abort(); });
  res.locals.releaseUpload = release;
  upload(req, res, err => { if (err || abort.signal.aborted) { release(); next(err || new Error('Upload cancelled.')); } else next(); });
}, async (req, res) => {
  const reservations: (() => void)[] = [];
  try {
  const room = res.locals.room as Room;
  const files = (req.files as Express.Multer.File[]) || [];
  const accepted: StoredTrack[] = []; const rejected: string[] = [];
  let roomBytes = room.tracks.reduce((s, t) => s + t.bytes + (t.artworkBytes || 0), 0);
  const discard = async (filename: string, bytes: number, remotePossible = true) => {
    // A rejected local staging file must not create a cloud deletion/outbox entry.
    if (storage.cloud && !remotePossible) { await storage.discardTemporary(filename); return; }
    try { await storage.removeFile(filename); }
    catch {
      room.stored.pendingDeletes ??= [];
      if (!room.stored.pendingDeletes.some(file => file.filename === filename)) room.stored.pendingDeletes.push({ filename, bytes });
      try { room.persist(); } catch { /* Cleanup persists the outbox before removing objects. */ }
      console.error('Rejected upload cleanup is pending; it will be retried.');
    }
  };
  for (const file of files) {
    let artworkFilename: string | null = null;
    let release: (() => void) | undefined;
    let audioMayExist = false, artworkMayExist = false, artworkBytes = 0;
    try {
      if (room.tracks.length + accepted.length >= 500 || roomBytes + file.size > maxRoomBytes) throw new Error('room storage limit reached');
      if (res.locals.uploadSignal.aborted) throw new Error('Upload cancelled.');
      const handle = await open(file.path, 'r'); const head = Buffer.alloc(64);
      try { await handle.read(head, 0, head.length, 0); } finally { await handle.close(); }
      const mime = validateAudioHeader(head, extname(file.filename), file.mimetype);
      const metadata = await readMetadata(file.path, res.locals.uploadSignal);
      const duration = metadata.duration;
      if (!duration || !Number.isFinite(duration) || duration <= 0) throw new Error('could not read audio duration');
      const id = basename(file.filename, extname(file.filename));
      const art = metadata.art;
      if (roomBytes + file.size + (art?.data.byteLength || 0) > maxRoomBytes) throw new Error('room storage limit reached');
      artworkBytes = art?.data.byteLength || 0;
      release = storage.reserve(file.size + artworkBytes, art ? 2 : 1);
      if (art) {
        artworkFilename = `${id}.${art.extension}`;
        await writeFile(resolve(storage.uploads, artworkFilename), art.data);
      }
      audioMayExist = true; // An interrupted request may have committed at the provider.
      await storage.putFile(file.filename, mime, res.locals.uploadSignal);
      if (artworkFilename && art) { artworkMayExist = true; await storage.putFile(artworkFilename, art.mime, res.locals.uploadSignal); }
      if (res.locals.uploadSignal.aborted) throw new Error('Upload cancelled.');
      if (storage.cloud) {
        await storage.discardTemporary(file.filename);
        if (artworkFilename) await storage.discardTemporary(artworkFilename);
      }
      accepted.push({ id, title: (metadata.title || basename(file.originalname, extname(file.originalname))).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200),
        artist: metadata.artist || 'Unknown artist', album: metadata.album, duration,
        bytes: file.size, mime, artworkBytes: art?.data.byteLength || 0,
        artwork: artworkFilename ? `/media/${room.stored.code}/artwork/${id}` : null,
        filename: file.filename, artworkFilename, uploadedBy: res.locals.member.name });
      roomBytes += file.size + (art?.data.byteLength || 0);
      reservations.push(release);
    } catch (e) {
      rejected.push(`${basename(file.originalname).slice(0, 200)}: Could not accept this audio file (format, size or storage limit).`);
      try {
        await discard(file.filename, file.size, audioMayExist);
        if (artworkFilename) await discard(artworkFilename, artworkBytes, artworkMayExist);
      } finally { release?.(); }
    }
  }
  if (accepted.length && res.locals.uploadSignal.aborted) {
    for (const track of accepted) { await discard(track.filename, track.bytes); if (track.artworkFilename) await discard(track.artworkFilename, track.artworkBytes || 0); }
    reservations.forEach(release => release());
    return;
  }
  if (accepted.length) {
    try { room.addTracks(accepted); }
    catch (e) {
      for (const track of accepted) { await discard(track.filename, track.bytes); if (track.artworkFilename) await discard(track.artworkFilename, track.artworkBytes || 0); }
      reservations.forEach(release => release());
      res.status(storage.healthy ? 413 : 503).json({ error: storage.healthy ? 'The room filled up during this upload. Try a smaller batch.' : 'Room storage is temporarily unavailable.' }); return;
    }
  }
  reservations.forEach(release => release());
  // Keep uploaded objects if the DB is temporarily unavailable: queued metadata retries reference them.
  try { await storage.flush(); }
  catch { res.status(503).json({ error: 'Music uploaded, but saving the library is delayed. Wait for reconnection before uploading it again.' }); return; }
  res.status(accepted.length ? 201 : 400).json({ uploaded: accepted.length, rejected, error: accepted.length ? undefined : rejected[0] || 'No audio files selected.' });
  } finally { reservations.forEach(release => release()); res.locals.releaseUpload?.(); }
});
app.get('/api/rooms/:code/audio/:id', requireRoom, async (req, res) => {
  const track = (res.locals.room as Room).tracks.find(t => t.id === req.params.id);
  if (!track) { res.sendStatus(404); return; }
  if (!validRange(req.headers.range, track.bytes)) { res.setHeader('Content-Range', `bytes */${track.bytes}`); res.sendStatus(416); return; }
  if (storage.cloud) {
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, await storage.signedUrl(track.filename)); return;
  }
  try { await stat(storage.localPath(track.filename)); }
  catch { res.status(404).json({ error: 'Audio file is missing from server storage.' }); return; }
  res.setHeader('Content-Type', track.mime);
  res.setHeader('Cache-Control', 'no-store');
  // The configured storage root may have hidden parents; the object basename is UUID-validated.
  res.sendFile(storage.localPath(track.filename), { dotfiles: 'allow' });
});
app.get('/media/:code/artwork/:id', requireRoom, async (req, res) => {
  if (!reads.take(req.ip || 'unknown')) { res.sendStatus(429); return; }
  const track = (res.locals.room as Room).tracks.find(t => t.id === req.params.id);
  if (!track?.artworkFilename) { res.sendStatus(404); return; }
  if (storage.cloud) {
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, await storage.signedUrl(track.artworkFilename)); return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(storage.localPath(track.artworkFilename), { dotfiles: 'allow' });
});
app.use('/api', (_req, res) => res.status(404).json({ error: 'API route not found.' }));

const wss = new WebSocketServer({ noServer: true, maxPayload: 8192, maxFragments: 128, maxBufferedChunks: 128, perMessageDeflate: false });
const roomCommands = new FixedWindowLimiter(24, 1000, limits.rooms);
const roomDevices = new FixedWindowLimiter(60, 1000, limits.rooms);
const upgrades = new FixedWindowLimiter(60, 60_000);
const connectionsByIP = new Map<string, number>();
server.on('upgrade', (req, socket, head) => {
  if (shuttingDown) { socket.destroy(); return; }
  if (req.url !== '/ws') { if (!dev) socket.destroy(); return; }
  try {
    const origin = req.headers.origin;
    const ip = clientAddress(req, app.get('trust proxy fn'));
    if (!origin || !requestAllowed(req.headers.host, origin, origins) || !upgrades.take(ip) || wss.clients.size >= limits.connections || (connectionsByIP.get(ip) || 0) >= 60) { socket.destroy(); return; }
  } catch { socket.destroy(); return; }
  try { wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req)); } catch { socket.destroy(); }
});
wss.on('connection', (ws, req) => {
  const ip = clientAddress(req, app.get('trust proxy fn'));
  connectionsByIP.set(ip, (connectionsByIP.get(ip) || 0) + 1);
  let room: Room | undefined; let id = ''; let alive = true; let expiresAt = 0;
  let windowStart = now(); let messageCount = 0;
  let timing: ReturnType<typeof setInterval> | null = null; let probeId = 0;
  const probes = new Map<number, number>();
  const joinDeadline = setTimeout(() => { if (!room) ws.close(4000, 'Join required'); }, 10_000);
  ws.on('error', () => {});
  const frames = new FixedWindowLimiter(20, 1000, 1);
  ws.on('ping', () => { if (!frames.take('frames')) ws.terminate(); });
  ws.on('pong', data => {
    const key = data.length === 4 ? data.readUInt32BE(0) : undefined;
    const sent = key === undefined ? undefined : probes.get(key);
    // A burst of unique replies to our own bounded probes is not unsolicited frame flooding.
    if (sent === undefined && !frames.take('frames')) { ws.terminate(); return; }
    alive = true; const d = room?.devices.get(id); const at = now();
    if (!d || d.socket !== ws) return;
    d.lastSeen = at;
    if (key === undefined || sent === undefined) return;
    probes.delete(key);
    if (at - sent > 2000) return;
    d.pingMs = at - sent; d.pingAt = at; d.rttMs = d.pingMs;
  });
  const probe = () => {
    if (!room || ws.readyState !== 1) return;
    const at = now();
    for (const [key, sent] of probes) if (at - sent >= 10_000) probes.delete(key);
    const key = probeId++ >>> 0, payload = Buffer.alloc(4); payload.writeUInt32BE(key);
    probes.set(key, at);
    // Browsers answer protocol pings without depending on page timers or report versions.
    try { ws.ping(payload); send(ws, { type: 'sync-tick' }); } catch { ws.terminate(); }
  };
  const commands = new FixedWindowLimiter(12, 1000, 1);
  ws.on('message', (raw, binary) => {
    if (ws.readyState !== 1) return;
    const received = now();
    if (received - windowStart > 1000) { windowStart = received; messageCount = 0; }
    if (++messageCount > 50) { ws.close(4008, 'Too many messages'); return; }
    try {
      if (binary) throw new Error('Text messages are required.');
      const message = validateMessage(JSON.parse(raw.toString()));
      if (message.type === 'join') {
        if (room) throw new Error('Already joined.');
        if (typeof message.code !== 'string' || typeof message.token !== 'string') throw new Error('Invalid room session.');
        const target = rooms.get(message.code); if (!target) throw new Error('Invalid room session.');
        const d = target.attach(ws, message.token, message.latencyMs, Boolean(message.active));
        expiresAt = target.stored.members.find(member => member.id === d.id)!.expiresAt!;
        room = target; id = d.id; clearTimeout(joinDeadline);
        timing = setInterval(probe, 100); probe(); return;
      }
      if (!room) throw new Error('Join a room first.');
      const d = room.devices.get(id); if (!d || d.socket !== ws) return;
      if (expiresAt <= Date.now()) { send(ws, { type: 'error', message: 'Session expired. Join again.', recoverable: false }); ws.close(4003, 'Session expired'); return; }
      if (!['ping', 'report'].includes(message.type) && !commands.take('commands', received)) { ws.close(4008, 'Too many commands'); return; }
      if (['action', 'get-state'].includes(message.type) && !roomCommands.take(room.stored.code, received)) { ws.close(4008, 'Too many room commands'); return; }
      if (message.type === 'device' && !roomDevices.take(room.stored.code, received)) { ws.close(4008, 'Too many device changes'); return; }
      d.lastSeen = received;
      if (message.type === 'ping') {
        if (Number.isFinite(message.sent) && Number.isFinite(message.id)) send(ws, { type: 'pong', id: message.id, sent: message.sent, received, serverTime: now() });
      } else if (message.type === 'get-state') send(ws, { type: 'state', room: room.snapshot() });
      else if (message.type === 'ready') room.ready(id, message.version, message.trackId, message.rttMs);
      else if (message.type === 'action') {
        if (message.version !== room.timeline.version) { send(ws, { type: 'stale', room: room.snapshot() }); return; }
        if (!['play', 'pause', 'seek', 'next', 'previous', 'shuffle', 'select', 'remove-queue', 'reset-queue', 'enqueue', 'enqueue-all', 'enqueue-played', 'mark-played', 'mark-all-played', 'mark-queue-played'].includes(message.action)) throw new Error('Invalid player action.');
        room.action(message.action, message);
      } else if (message.type === 'device') {
        room.updateDevice(id, Boolean(message.active), message.latencyMs);
      } else if (message.type === 'report') {
        d.watchListeners = Boolean(message.watchListeners); d.reportAt = received;
        if (message.version !== undefined && message.version !== room.timeline.version) return;
        d.autoDelayMs = message.autoDelayMs ?? d.autoDelayMs;
        d.latencyMs = message.latencyMs ?? d.latencyMs;
        d.driftMs = typeof message.driftMs === 'number' && Number.isFinite(message.driftMs) ? Math.min(60_000, Math.max(-60_000, message.driftMs)) : null;
        d.syncState = typeof message.state === 'string' ? message.state.slice(0, 40) : 'waiting';
        d.ready = Boolean(message.ready);
      }
    } catch { send(ws, { type: 'error', message: room ? 'Invalid or unavailable room action.' : 'Invalid room session.', recoverable: Boolean(room) }); if (!room) ws.close(4003, 'Invalid room session'); }
  });
  const heartbeat = setInterval(() => {
    if ((room && expiresAt <= Date.now()) || !alive) { ws.terminate(); return; }
    alive = false; try { ws.ping(); } catch { ws.terminate(); }
  }, 20_000);
  ws.on('close', () => { clearTimeout(joinDeadline); clearInterval(heartbeat); if (timing) clearInterval(timing); probes.clear(); try { room?.detach(id, ws); } catch { checkpointFailed(); } const count = (connectionsByIP.get(ip) || 1) - 1; if (count) connectionsByIP.set(ip, count); else connectionsByIP.delete(ip); });
});

if (dev) {
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({ server: { middlewareMode: true, hmr: { server } }, appType: 'spa' });
  app.use(vite.middlewares);
} else {
  app.get('/robots.txt', (_req, res) => res.type('text/plain').send(`User-agent: *\nAllow: /$\nDisallow: /api/\nDisallow: /media/\nDisallow: /ws\nDisallow: /health\nDisallow: /readyz\nDisallow: /*?\nSitemap: ${siteOrigin}/sitemap.xml\n`));
  app.get('/sitemap.xml', (_req, res) => res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${siteOrigin}/</loc></url></urlset>`));
  app.get('/index.html', (_req, res) => { res.setHeader('Cache-Control', 'no-store'); res.redirect(308, siteOrigin + '/'); });
  app.use((req, res, next) => {
    let path: string;
    try { path = decodeURIComponent(req.path); } catch { res.sendStatus(400); return; }
    if (path.split(/[\\/]/).some(part => part.startsWith('.'))) { res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.sendStatus(404); return; }
    next();
  });
  app.use(express.static(resolve('dist/client'), { maxAge: '1h', index: false, dotfiles: 'deny', setHeaders(res, path) {
    if (path.endsWith('sw.js') || path.endsWith('manifest.webmanifest')) res.setHeader('Cache-Control', 'no-cache');
    else if (path.includes('/assets/') || path.includes('\\assets\\')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  } }));
  app.use((req, res, next) => {
    if (req.path === '/ws' || req.path.startsWith('/media/') || req.path.startsWith('/assets/') || req.path.split('/').some(part => part.startsWith('.')) || /\.[a-z0-9]{1,10}$/i.test(req.path)) { res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.sendStatus(404); return; } next();
  });
  app.get('/{*path}', (req, res) => { if (req.path !== '/') res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.setHeader('Cache-Control', 'no-store'); res.type('html').send(entry); });
}
app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
  if (res.headersSent) { res.destroy(); return; }
  const status = err instanceof multer.MulterError || err.status === 413 ? 413 : err.status === 400 || err instanceof PublicError ? 400 : 500;
  res.status(status).json({ error: status === 413 ? `Upload limit: 20 files, ${maxFileMB} MB each. Upload a smaller batch.` : 'Request could not be processed.' });
});
let checkpointWarning = false;
function checkpointFailed(): void { if (!checkpointWarning) { checkpointWarning = true; console.error('Room checkpoint failed; storage needs attention.'); } }
const tick = setInterval(() => { for (const room of rooms.all.values()) { try { room.tick(); } catch { checkpointFailed(); } } }, 200);
const diagnostics = setInterval(() => { for (const room of rooms.all.values()) room.broadcastDiagnostics(); }, 100);
let lastCheckpoint = Date.now();
const maintenance = setInterval(() => {
  const checkpoint = Date.now() - lastCheckpoint >= (storage.cloud ? 30_000 : 5000);
  requests.sweep(); joins.sweep(); globalJoins.sweep(); reads.sweep(); upgrades.sweep(); roomCommands.sweep(now()); roomDevices.sweep(now());
  for (const room of rooms.all.values()) {
    for (const [id, device] of room.devices) if (!device.connected && now() - device.lastSeen > 300_000) room.devices.delete(id);
    void cleanupDeletedFiles(room);
    try {
      if (checkpoint && room.timeline.status === 'playing') room.persist();
      if ([...room.devices.values()].some(d => d.connected)) room.broadcast();
    } catch { checkpointFailed(); }
  }
  if (checkpoint) lastCheckpoint = Date.now();
}, 5000);
server.listen(port, '0.0.0.0', () => console.log(`LetItSync listening on 0.0.0.0:${port}; public origin ${siteOrigin}${dev ? ' (development)' : ''}`));
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(tick); clearInterval(maintenance); clearInterval(diagnostics);
  const uploadsDone = Promise.all([...uploadJobs].map(job => { job.abort.abort(); job.request.destroy(); return job.done; }));
  for (const ws of wss.clients) ws.close(1001, 'Server restarting');
  server.close(() => { void uploadsDone.then(async () => {
    for (const room of rooms.all.values()) { try { room.shutdown(); } catch { checkpointFailed(); } }
    await storage.close();
  }).then(() => process.exit(0), () => { console.error('Final room checkpoint could not be saved.'); process.exit(1); }); });
  server.closeIdleConnections();
  setTimeout(() => { for (const ws of wss.clients) ws.terminate(); server.closeAllConnections(); }, 5000).unref();
  setTimeout(() => process.exit(1), 25_000).unref();
}
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
