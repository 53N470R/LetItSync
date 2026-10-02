// LetItSync server: rooms, per-room song library, shared queue and the master clock.
//
// Sync model: the server owns one timeline per room. While a song plays we store
// `startedAt` = the server time (ms) at which position 0 of the song is/was heard.
// Every client estimates the server clock (NTP-style ping/pong) and steers its own
// audio so that position == (serverNow - startedAt) / 1000.

import express from 'express';
import { WebSocketServer } from 'ws';
import multer from 'multer';
import { parseFile } from 'music-metadata';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createStorage } from './storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const TMP_DIR = path.join(DATA_DIR, 'tmp');
fs.mkdirSync(TMP_DIR, { recursive: true });

const HOST = process.env.HOST || '0.0.0.0';
const storage = createStorage({ dataDir: DATA_DIR });

console.log(`Starting LetItSync with Node ${process.version} on ${HOST}:${PORT}`);
console.log(`Initializing storage: ${storage.kind}`);
const storageInitStartedAt = Date.now();
try {
  await storage.init();
  console.log(`Storage initialized successfully in ${Date.now() - storageInitStartedAt} ms`);
} catch (error) {
  console.error('Storage initialization failed:', error);
  throw error;
}

// Lead times give every device a moment to buffer before the shared start instant.
const LEAD_NEW = 1500;    // user picked a new song
const LEAD_AUTO = 0;      // the previous song already supplied the transition lead time
const LEAD_RESUME = 900;  // resume / restart (data already buffered)
const LEAD_SEEK = 900;
const READY_TIMEOUT_MS = 1200;
const HISTORY_MAX = 50;
const EMPTY_PAUSE_MS = 10 * 60 * 1000; // pause a room nobody has been in for 10 min
// Supabase's free plan caps single files at 50 MB, so default to that when using it.
const MAX_FILE_MB = Number(process.env.MAX_FILE_MB) || (storage.kind.startsWith('Supabase') ? 50 : 200);

// Room codes: 3-12 characters, any language or symbol, not case sensitive ("party" = "PARTY").
const CODE_MIN = 3, CODE_MAX = 12;
const canonCode = (v) => String(v ?? '').normalize('NFKC').replace(/\p{C}/gu, '').replace(/\s+/g, ' ').trim().toUpperCase();
const validCode = (c) => { const n = [...c].length; return n >= CODE_MIN && n <= CODE_MAX; };
const FILE_RE = /^[a-f0-9]{12}\.[a-z0-9]{2,5}$/;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion
const AUDIO_TYPES = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.mp4': 'audio/mp4', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac', '.webm': 'audio/webm', '.weba': 'audio/webm' };
const AUDIO_EXT = new Set(Object.keys(AUDIO_TYPES));
const MIME_EXT = { 'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac',
  'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/flac': '.flac', 'audio/webm': '.webm' };

const now = () => performance.timeOrigin + performance.now();
const hex = (n = 6) => crypto.randomBytes(n).toString('hex');
const cleanText = (v, max = 200) => String(v ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, max);

// ---------------------------------------------------------------- rooms ----

const rooms = new Map();    // rooms currently in memory
const loading = new Map();  // code -> in-flight load, so parallel requests share one
const roomPrefix = (code) => (/^[A-Z0-9]+$/.test(code) ? `rooms/${code}` : `rooms/u-${Buffer.from(code).toString('hex')}`);
const roomKey = (code) => `${roomPrefix(code)}/room.json`;
const fileKey = (code, sub, file) => `${roomPrefix(code)}/${sub}/${file}`;
const songKeys = (code, s) => [fileKey(code, 'files', s.file), ...(s.cover ? [fileKey(code, 'covers', s.cover)] : [])];

function hydrate(d) {
  return {
    code: d.code,
    createdAt: d.createdAt || Date.now(),
    library: d.library || [],
    queue: d.queue || [],
    history: d.history || [],
    current: d.current || null,
    playback: { generation: 0, preparing: false,
      ...(d.playback || { playing: false, startedAt: 0, pos: 0 }) },
    pending: null,
    clients: new Set(),
    timer: null, emptyTimer: null, membersTimer: null, saveTimer: null,
    saving: Promise.resolve(),
  };
}

async function loadRoom(code) {
  code = canonCode(code);
  if (!validCode(code)) return null;
  if (rooms.has(code)) return rooms.get(code);
  if (!loading.has(code)) {
    loading.set(code, (async () => {
      const data = await storage.getJSON(roomKey(code));
      if (!data) return null;
      if (rooms.has(code)) return rooms.get(code);
      const room = hydrate(data);
      normalize(room); // also cleans up duplicates saved by older versions
      // A server restart interrupts playback: resume later from where it was.
      if (room.playback.playing || room.playback.preparing) room.playback = {
        playing: false, preparing: false, startedAt: 0,
        pos: clampPos(room, room.playback.playing ? (now() - room.playback.startedAt) / 1000 : room.playback.pos),
        generation: room.playback.generation + 1,
      };
      rooms.set(code, room);
      fillMissingCovers(room); // background: find art for songs uploaded without any
      return room;
    })().finally(() => loading.delete(code)));
  }
  return loading.get(code);
}

function persist(room) {
  if (room.deleted) return;
  clearTimeout(room.saveTimer);
  room.saveTimer = setTimeout(() => saveNow(room), 250);
}

function saveNow(room) {
  const { code, createdAt, library, queue, history, current, playback } = room;
  const data = structuredClone({ code, createdAt, library, queue, history, current, playback });
  room.saving = room.saving.then(async () => {
    if (!room.deleted) await storage.putJSON(roomKey(code), data);
  }).catch((e) => console.error('Save failed', code, e));
  return room.saving;
}

const findSong = (room, id) => room.library.find((s) => s.id === id);

function position(room) {
  const p = room.playback;
  return p.playing ? Math.max(0, (now() - p.startedAt) / 1000) : p.pos;
}

function clampPos(room, pos) {
  const s = room.current && findSong(room, room.current.songId);
  const max = s?.duration ? Math.max(0, s.duration - 0.5) : Infinity;
  return Math.max(0, Math.min(pos || 0, max));
}

function start(room, pos = 0, lead = LEAD_NEW) {
  clearTimeout(room.pending?.timer);
  clearTimeout(room.timer);
  const generation = (room.playback.generation || 0) + 1;
  if (lead === LEAD_AUTO) {
    room.pending = null;
    room.playback = { playing: true, preparing: false, startedAt: now() - pos * 1000, pos, generation };
    scheduleEnd(room);
    return;
  }
  room.playback = { playing: false, preparing: true, startedAt: 0, pos, generation };
  room.pending = { generation, ready: new Set(), participants: new Set([...room.clients].map((c) => c.id)), lead,
    timer: setTimeout(() => commitStart(room, generation), READY_TIMEOUT_MS) };
}

function pause(room) {
  const pos = clampPos(room, position(room));
  clearTimeout(room.pending?.timer); room.pending = null;
  room.playback = { playing: false, preparing: false, startedAt: 0, pos,
    generation: (room.playback.generation || 0) + 1 };
  clearTimeout(room.timer);
}

function commitStart(room, generation) {
  const pending = room.pending;
  if (!pending || pending.generation !== generation || room.playback.generation !== generation) return;
  clearTimeout(pending.timer); room.pending = null;
  const networkLead = Math.max(0, ...[...room.clients].map((c) => Math.min(1500, c.rtt || 0) * 2));
  room.playback = { ...room.playback, playing: true, preparing: false,
    startedAt: now() + Math.max(pending.lead, networkLead + 500) - room.playback.pos * 1000 };
  scheduleEnd(room);
  changed(room);
}

function readyToStart(room, client, generation) {
  const pending = room.pending;
  if (!pending || pending.generation !== generation) return;
  pending.ready.add(client.id);
  if ([...room.clients].filter((c) => pending.participants.has(c.id))
      .every((candidate) => pending.ready.has(candidate.id))) commitStart(room, generation);
}

function scheduleEnd(room) {
  clearTimeout(room.timer);
  room.timer = null;
  const p = room.playback;
  if (!p.playing || !room.current) return;
  const song = findSong(room, room.current.songId);
  if (!song?.duration) return; // a client will report the duration or the `ended` event
  const qid = room.current.qid;
  const generation = p.generation;
  const endAt = p.startedAt + song.duration * 1000;
  room.timer = setTimeout(() => {
    if (room.current?.qid !== qid || room.playback.generation !== generation || !room.playback.playing) return;
    advance(room, LEAD_AUTO);
    changed(room);
  }, Math.max(0, endAt - now()) + 120);
}

function pushHistory(room, item) {
  room.history.push(item);
  if (room.history.length > HISTORY_MAX) room.history.splice(0, room.history.length - HISTORY_MAX);
}

// A song is never listed twice: it's either playing now, in the queue (once), or in
// recently played (once, at its latest spot). Queue beats history; the first queued copy wins.
function normalize(room) {
  const cur = room.current?.songId;
  const seen = new Set(cur ? [cur] : []);
  room.queue = room.queue.filter((q) => !seen.has(q.songId) && seen.add(q.songId));
  const hist = [];
  for (let i = room.history.length - 1; i >= 0; i--) {
    const h = room.history[i];
    if (!seen.has(h.songId)) { seen.add(h.songId); hist.unshift(h); }
  }
  room.history = hist;
}

const isQueuedOrPlaying = (room, songId) => room.current?.songId === songId || room.queue.some((q) => q.songId === songId);

// When the queue runs out, recently played becomes the new queue: each song once, shuffled,
// and not starting with the song that just ended. So the room loops forever.
function refillFromHistory(room) {
  const seen = new Set();
  const items = [];
  for (const h of room.history) {
    if (seen.has(h.songId) || !findSong(room, h.songId)) continue;
    seen.add(h.songId);
    items.push({ qid: hex(), songId: h.songId, by: h.by });
  }
  if (!items.length) return false;
  const justPlayed = room.history.at(-1)?.songId;
  shuffleInPlace(items);
  if (items.length > 1 && items[0].songId === justPlayed) {
    const k = 1 + crypto.randomInt(items.length - 1);
    [items[0], items[k]] = [items[k], items[0]];
  }
  room.queue = items;
  room.history = [];
  broadcast(room, { type: 'activity', text: 'Queue finished. Playing recently played songs, shuffled.' });
  return true;
}

function advance(room, lead = LEAD_NEW) {
  if (room.current) pushHistory(room, room.current);
  if (!room.queue.length) refillFromHistory(room); // loop: only once every queued song has played
  room.current = room.queue.shift() || null;
  normalize(room);
  if (room.current) start(room, 0, lead);
  else {
    clearTimeout(room.pending?.timer); room.pending = null;
    room.playback = { playing: false, preparing: false, startedAt: 0, pos: 0,
      generation: (room.playback.generation || 0) + 1 };
    clearTimeout(room.timer);
  }
}

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// ------------------------------------------------------------ messaging ----

function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }

function broadcast(room, msg, except) {
  const data = JSON.stringify(msg);
  for (const c of room.clients) if (c !== except && c.ws.readyState === 1) c.ws.send(data);
}

const stateMsg = (room) => ({
  type: 'state', queue: room.queue, history: room.history.slice(-30),
  current: room.current, playback: room.playback,
});

function changed(room) { persist(room); broadcast(room, stateMsg(room)); }

function membersList(room) {
  return [...room.clients].map((c) => ({
    id: c.id, cid: c.cid, name: c.name, device: c.device, listening: c.listening,
    err: c.err, offset: c.offset, lat: c.lat, rtt: c.rtt, joinedAt: c.joinedAt,
  }));
}

function membersChanged(room, immediate = false) {
  if (immediate) {
    clearTimeout(room.membersTimer); room.membersTimer = null;
    broadcast(room, { type: 'members', members: membersList(room) });
  } else if (!room.membersTimer) {
    room.membersTimer = setTimeout(() => { room.membersTimer = null; broadcast(room, { type: 'members', members: membersList(room) }); }, 1500);
  }
}

// ------------------------------------------------------------- commands ----

const num = (v) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(num(v) ?? hi)));

function command(room, client, m) {
  const who = client.name;
  const item = (songId) => ({ qid: hex(), songId, by: who });
  let text = null;
  let libChanged = false;

  switch (m.action) {
    case 'play':
      if (!room.current) { if (!room.queue.length && !room.history.length) return; advance(room); text = `${who} started the music`; }
      else if (!room.playback.playing && !room.playback.preparing) { start(room, room.playback.pos, LEAD_RESUME); text = `${who} pressed play`; }
      else return;
      break;
    case 'pause':
      if (!room.playback.playing && !room.playback.preparing) return;
      pause(room); text = `${who} paused`;
      break;
    case 'next':
      if (!room.current && !room.queue.length && !room.history.length) return;
      advance(room); text = `${who} skipped to the next song`;
      break;
    case 'prev':
      if (room.current && position(room) > 3) start(room, 0, LEAD_RESUME);
      else if (room.history.length) {
        if (room.current) room.queue.unshift(room.current);
        room.current = room.history.pop();
        start(room, 0, LEAD_NEW);
      } else if (room.current) start(room, 0, LEAD_RESUME);
      else return;
      text = `${who} went back`;
      break;
    case 'seek': {
      const p = num(m.pos);
      if (!room.current || p == null) return;
      const pos = clampPos(room, p);
      if (room.playback.playing || room.playback.preparing) start(room, pos, LEAD_SEEK);
      else { room.playback.pos = pos; room.playback.generation = (room.playback.generation || 0) + 1; }
      break;
    }
    case 'playNow': {
      const s = findSong(room, m.songId); if (!s) return;
      if (room.current) pushHistory(room, room.current);
      room.current = item(s.id);
      start(room, 0, LEAD_NEW);
      text = `${who} is playing “${s.title}”`;
      break;
    }
    case 'playNext': { // if it's already queued, it moves to the front instead of being copied
      const s = findSong(room, m.songId); if (!s || room.current?.songId === s.id) return;
      room.queue = room.queue.filter((q) => q.songId !== s.id);
      room.queue.unshift(item(s.id));
      if (!room.current) advance(room);
      text = `${who} set “${s.title}” to play next`;
      break;
    }
    case 'addQueue': {
      const s = findSong(room, m.songId); if (!s || isQueuedOrPlaying(room, s.id)) return;
      room.queue.push(item(s.id));
      if (!room.current) advance(room);
      text = `${who} added “${s.title}” to the queue`;
      break;
    }
    case 'addMany': {
      const ids = [...new Set(Array.isArray(m.songIds) ? m.songIds : [])]
        .filter((id) => findSong(room, id) && !isQueuedOrPlaying(room, id)).slice(0, 2000);
      if (!ids.length) return;
      if (m.shuffle) shuffleInPlace(ids);
      for (const id of ids) room.queue.push(item(id));
      if (!room.current) advance(room);
      text = `${who} queued ${ids.length} song${ids.length === 1 ? '' : 's'}`;
      break;
    }
    case 'playQueued': { // tap a queued song: play it right now
      const i = room.queue.findIndex((q) => q.qid === m.qid); if (i < 0) return;
      const [it] = room.queue.splice(i, 1);
      if (room.current) pushHistory(room, room.current);
      room.current = it;
      start(room, 0, LEAD_NEW);
      text = `${who} jumped to “${findSong(room, it.songId)?.title ?? 'a song'}”`;
      break;
    }
    case 'removeQueue': {
      const i = room.queue.findIndex((q) => q.qid === m.qid); if (i < 0) return;
      room.queue.splice(i, 1);
      break;
    }
    case 'unqueueSong': { // take every queued copy of a song out of the queue; the library keeps it
      const before = room.queue.length;
      room.queue = room.queue.filter((q) => q.songId !== m.songId);
      if (room.queue.length === before) return;
      break;
    }
    case 'moveQueue': {
      const i = room.queue.findIndex((q) => q.qid === m.qid); if (i < 0) return;
      const [it] = room.queue.splice(i, 1);
      room.queue.splice(clampInt(m.to, 0, room.queue.length), 0, it);
      break;
    }
    case 'fromHistory': { // pull an already-played song back into the queue
      const i = room.history.findIndex((q) => q.qid === m.qid);
      if (i < 0 || room.current?.songId === room.history[i].songId) return;
      const [it] = room.history.splice(i, 1);
      room.queue = room.queue.filter((q) => q.songId !== it.songId);
      const to = m.to == null ? room.queue.length : clampInt(m.to, 0, room.queue.length);
      room.queue.splice(to, 0, { qid: hex(), songId: it.songId, by: who });
      if (!room.current) advance(room);
      text = `${who} brought back “${findSong(room, it.songId)?.title ?? 'a song'}”`;
      break;
    }
    case 'playHistory': {
      const i = room.history.findIndex((q) => q.qid === m.qid); if (i < 0) return;
      const [it] = room.history.splice(i, 1);
      if (room.current) pushHistory(room, room.current);
      room.current = { qid: hex(), songId: it.songId, by: who };
      start(room, 0, LEAD_NEW);
      text = `${who} replayed “${findSong(room, it.songId)?.title ?? 'a song'}”`;
      break;
    }
    case 'shuffle':
      if (room.queue.length < 2) return;
      shuffleInPlace(room.queue); text = `${who} shuffled the queue`;
      break;
    case 'clearQueue':
      if (!room.queue.length) return;
      room.queue = []; text = `${who} cleared the queue`;
      break;
    case 'clearHistory':
      if (!room.history.length) return;
      room.history = [];
      break;
    case 'removeSong': {
      const s = findSong(room, m.songId); if (!s) return;
      room.library = room.library.filter((x) => x.id !== s.id);
      room.queue = room.queue.filter((q) => q.songId !== s.id);
      room.history = room.history.filter((q) => q.songId !== s.id);
      if (room.current?.songId === s.id) { room.current = null; advance(room); }
      deleteSongFiles(room, s);
      libChanged = true;
      text = `${who} removed “${s.title}” from the room`;
      break;
    }
    case 'removeAll': {
      // Only the songs the person saw when they confirmed; anything uploaded meanwhile stays.
      const ids = new Set(Array.isArray(m.songIds) ? m.songIds.map(String) : []);
      const gone = room.library.filter((s) => ids.has(s.id));
      if (!gone.length) return;
      room.library = room.library.filter((s) => !ids.has(s.id));
      room.queue = room.queue.filter((q) => !ids.has(q.songId));
      room.history = room.history.filter((q) => !ids.has(q.songId));
      if (room.current && ids.has(room.current.songId)) { room.current = null; advance(room); }
      for (const s of gone) deleteSongFiles(room, s);
      libChanged = true;
      text = `${who} deleted ${gone.length === 1 ? `“${gone[0].title}”` : `all ${gone.length} songs`} from the room`;
      break;
    }
    case 'ended': { // fallback when the server doesn't know a song's duration
      if (room.current?.qid !== m.qid || !room.playback.playing) return;
      const s = findSong(room, room.current.songId);
      if (s?.duration && position(room) < s.duration - 3) return;
      advance(room, LEAD_AUTO);
      break;
    }
    case 'duration': {
      const s = findSong(room, m.songId); const d = num(m.duration);
      if (!s || s.duration > 0 || d == null || d <= 0 || d > 86400) return;
      s.duration = Math.round(d * 1000) / 1000;
      libChanged = true;
      if (room.current?.songId === s.id) scheduleEnd(room);
      break;
    }
    default:
      return;
  }

  normalize(room);
  persist(room);
  if (libChanged) broadcast(room, { type: 'library', songs: room.library });
  broadcast(room, stateMsg(room));
  if (text) broadcast(room, { type: 'activity', text }, client);
}

function deleteSongFiles(room, s) {
  storage.remove(songKeys(room.code, s)).catch((e) => console.error('Could not delete song files', e));
}

// -------------------------------------------------------------- uploads ----

function sha1File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

function fixName(name) {
  // busboy hands us UTF-8 filenames decoded as latin1; undo that when it applies.
  const fixed = Buffer.from(name, 'latin1').toString('utf8');
  return fixed.includes('�') ? name : fixed;
}

async function ingest(room, f, by) {
  const original = fixName(f.originalname || 'song');
  let ext = path.extname(original).toLowerCase();
  if (!AUDIO_EXT.has(ext)) ext = MIME_EXT[f.mimetype] || '';
  if (!ext) return { skipped: `${original}: not an audio file` };

  const hash = await sha1File(f.path);
  const dup = room.library.find((s) => s.hash === hash);
  if (dup) return { existing: dup, skipped: `${original}: already in the library as “${dup.title}”` };

  let meta = null;
  try { meta = await parseFile(f.path, { duration: true }); } catch { /* unreadable tags are fine */ }

  const id = hex();
  const file = id + ext;
  await storage.putFile(fileKey(room.code, 'files', file), f.path, AUDIO_TYPES[ext]);

  let cover = null;
  const pic = meta?.common?.picture?.[0];
  if (pic?.data?.length) {
    const png = String(pic.format).includes('png');
    cover = id + (png ? '.png' : '.jpg');
    await storage.putBuffer(fileKey(room.code, 'covers', cover), Buffer.from(pic.data), png ? 'image/png' : 'image/jpeg');
  }

  const base = path.basename(original, path.extname(original)).replace(/_/g, ' ').trim();
  let title = cleanText(meta?.common?.title);
  let artist = cleanText(meta?.common?.artist || meta?.common?.albumartist);
  if (!title) {
    const parts = base.split(' - ');
    if (parts.length >= 2 && !artist) { artist = parts[0].trim(); title = parts.slice(1).join(' - ').trim(); }
    else title = base;
  }
  const song = {
    id, file, cover, hash,
    title: cleanText(title) || 'Untitled',
    artist, album: cleanText(meta?.common?.album),
    duration: meta?.format?.duration ? Math.round(meta.format.duration * 1000) / 1000 : 0,
    size: f.size, addedBy: by, addedAt: Date.now(),
  };
  room.library.push(song);
  return { song };
}

// ------------------------------------------------------------ cover art ----
// Many song files (YouTube converters, some download sites) carry no embedded picture.
// For those we look the song up in Apple's free public music catalogue and only use a
// cover when the title AND artist match, so a song never gets someone else's artwork.

const norm = (s) => String(s || '').toLowerCase()
  .replace(/\(.*?\)|\[.*?\]|\bfeat\.?.*$|\bft\.?.*$/g, ' ')   // drop "(From ...)", "[Official]", "feat. X"
  .normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const words = (s) => norm(s).split(' ').filter((w) => w.length > 1);

// Hindi titles get spelled many ways in English ("Shayrana", "Shayarana", "Shaayraana"),
// so titles are also compared by their consonant skeleton: vowels after the first letter
// dropped and doubled letters collapsed.
const skeleton = (s) => norm(s).split(' ').map((w) => (w[0] + w.slice(1).replace(/[aeiou]/g, '')).replace(/(.)\1+/g, '$1')).join(' ');
// The same idea with the spaces removed and silent "h" ignored, for word-split spellings:
// "Yefitoor Mera" = "Yeh Fitoor Mera", "Kabi" = "Kabhi".
const squash = (s) => {
  const t = norm(s).replace(/ /g, '');
  return t ? (t[0] + t.slice(1).replace(/[aeiouh]/g, '')).replace(/(.)\1+/g, '$1') : '';
};

// 'exact' = same title in any spelling; 'prefix' = one adds words ("... Today"); null = different.
function titleMatch(song, hit) {
  const a = norm(song.title); const b = norm(hit.trackName);
  if (!a || !b) return null;
  if (a === b || skeleton(song.title) === skeleton(hit.trackName) || squash(song.title) === squash(hit.trackName)) return 'exact';
  const pre = (x, y) => x.startsWith(`${y} `) || y.startsWith(`${x} `);
  if (pre(a, b) || pre(skeleton(song.title), skeleton(hit.trackName))) return 'prefix';
  return null;
}

function artistMatches(song, hit) {
  const artists = words(song.artist);
  if (!artists.length) return false;
  const hitArtist = new Set(words(`${hit.artistName} ${hit.collectionArtistName || ''}`));
  return artists.some((w) => hitArtist.has(w));
}

// Best cover in a list of results. Title + artist match is certain. Without one, an exact
// title is accepted when the song has no artist, or when the title has 3+ words (too specific
// to be a coincidence). Short titles with an unknown artist are skipped to avoid wrong art.
function pickCover(song, results) {
  const withArt = results.filter((r) => r.artworkUrl100);
  const sure = withArt.find((r) => titleMatch(song, r) && artistMatches(song, r));
  if (sure) return { hit: sure, sure: true };
  const specific = !words(song.artist).length || norm(song.title).split(' ').length >= 3;
  const exact = withArt.find((r) => titleMatch(song, r) === 'exact');
  return exact && specific ? { hit: exact, sure: false } : null;
}

async function findCoverOnline(song) {
  const full = `${norm(song.artist)} ${norm(song.title)}`.trim();
  if (!full) return { done: true };
  // Indian store first, then the US store (it often has other spellings), then title only.
  const tries = [[full, 'IN'], [full, 'US'], [norm(song.title), 'IN'], [norm(song.title), 'US']];
  let hit = null; let fallback = null;
  for (const [term, country] of tries) {
    if (!term) continue;
    const q = new URLSearchParams({ term, media: 'music', entity: 'song', limit: '15', country });
    const res = await fetch(`https://itunes.apple.com/search?${q}`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return { done: false }; // try again another time
    const pick = pickCover(song, (await res.json()).results || []);
    if (pick?.sure) { hit = pick.hit; break; }
    if (pick && !fallback) fallback = pick.hit;
  }
  hit = hit || fallback;
  if (!hit) return { done: true };
  const img = await fetch(hit.artworkUrl100.replace(/\/\d+x\d+bb\./, '/600x600bb.'), { signal: AbortSignal.timeout(15000) });
  if (!img.ok) return { done: false };
  return { done: true, image: Buffer.from(await img.arrayBuffer()) };
}

// Bump when the matching improves so songs checked by an older version get another try.
const ART_VERSION = 2;

// Works through a room's songs that have no cover, one at a time, in the background.
async function fillMissingCovers(room) {
  if (room.coverJob || room.deleted) return;
  room.coverJob = true;
  try {
    for (const song of room.library.filter((s) => !s.cover && s.artChecked !== ART_VERSION)) {
      if (room.deleted) return;
      let found;
      try { found = await findCoverOnline(song); } catch { found = { done: false }; }
      if (!findSong(room, song.id)) continue; // deleted meanwhile
      if (found.image) {
        const cover = `${song.id}.jpg`;
        try {
          await storage.putBuffer(fileKey(room.code, 'covers', cover), found.image, 'image/jpeg');
          song.cover = cover;
        } catch (e) { console.error('Could not save cover', e.message); continue; }
      }
      if (found.done) song.artChecked = ART_VERSION;
      if (found.image || found.done) {
        persist(room);
        if (found.image) broadcast(room, { type: 'library', songs: room.library });
      }
      await new Promise((r) => setTimeout(r, 400)); // be gentle with the catalogue
    }
  } finally {
    room.coverJob = false;
  }
}

// ------------------------------------------------------------------ http ----

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true); // behind Render's / a tunnel's HTTPS proxy

// Wrap async route handlers so a storage hiccup answers 500 instead of hanging the request.
const safe = (fn) => (req, res, next) => fn(req, res, next).catch((e) => {
  console.error(e);
  if (!res.headersSent) res.status(500).json({ error: 'Server storage problem. Try again in a moment.' });
});

app.get('/healthz', (req, res) => res.json({ ok: true, storage: storage.kind, rooms: rooms.size }));

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, file) { if (/\.(html|js|css|webmanifest)$/.test(file)) res.setHeader('Cache-Control', 'no-cache'); },
}));

app.get('/r/:code', (req, res) => res.redirect(`/?room=${encodeURIComponent(canonCode(req.params.code))}`));

app.post('/api/rooms', express.json(), safe(async (req, res) => {
  let code = canonCode(req.body?.code);
  if (code) {
    if (!validCode(code)) return res.status(400).json({ error: `Room codes must be ${CODE_MIN} to ${CODE_MAX} characters.` });
    if (await loadRoom(code)) return res.status(409).json({ error: `Room ${code} already exists. Join it instead, or pick another code.` });
  } else {
    do { code = Array.from({ length: 5 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join(''); } while (await loadRoom(code));
  }
  const room = hydrate({ code });
  rooms.set(code, room);
  await saveNow(room);
  res.json({ code });
}));

// What each phone's sync is doing right now (newest first), for tracking down a phone that's out of sync.
app.get('/api/rooms/:code/debug', safe(async (req, res) => {
  const room = await loadRoom(req.params.code);
  if (!room) return res.status(404).json({ error: 'No room with that code.' });
  res.json({
    serverNow: new Date().toISOString(), playback: room.playback, current: room.current,
    members: [...room.clients].map((c) => ({ name: c.name, device: c.device, listening: c.listening, log: [...c.dbg].reverse() })),
  });
}));

app.get('/api/rooms/:code', safe(async (req, res) => {
  const room = await loadRoom(req.params.code);
  if (!room) return res.status(404).json({ error: 'No room with that code.' });
  res.json({ code: room.code, songs: room.library.length, members: room.clients.size });
}));

// Permanently delete a room: its songs, queue and history. Anyone inside is sent home.
app.delete('/api/rooms/:code', express.json(), safe(async (req, res) => {
  const room = await loadRoom(req.params.code);
  if (!room) return res.status(404).json({ error: 'No room with that code.' });
  const by = cleanText(req.body?.by, 24) || 'Someone';
  room.deleted = true;
  clearTimeout(room.pending?.timer); room.pending = null;
  for (const t of ['timer', 'emptyTimer', 'membersTimer', 'saveTimer']) clearTimeout(room[t]);
  for (const c of room.clients) {
    send(c.ws, { type: 'error', deleted: true, error: `Room ${room.code} was deleted by ${by}.` });
    c.ws.close(4004, 'room deleted');
  }
  rooms.delete(room.code);
  try {
    await room.saving;
    const keys = [roomKey(room.code), ...room.library.flatMap((s) => songKeys(room.code, s))];
    await storage.removeRoom(roomPrefix(room.code), keys);
  } catch (e) {
    console.error('Delete failed', room.code, e);
    return res.status(500).json({ error: 'Could not delete the room files.' });
  }
  console.log(`Room ${room.code} deleted by ${by}`);
  res.json({ ok: true });
}));

const upload = multer({ dest: TMP_DIR, limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 100 } });

app.post('/api/rooms/:code/upload', safe(async (req, res, next) => {
  const room = await loadRoom(req.params.code);
  if (!room) return res.status(404).json({ error: 'Room not found.' });
  req.room = room;
  upload.array('files', 100)(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `Songs must be under ${MAX_FILE_MB} MB.` : err.message });
    next();
  });
}), safe(async (req, res) => {
  const room = req.room;
  const by = cleanText(req.body?.by, 24) || 'Someone';
  const added = [];
  const skipped = [];
  const existing = [];
  for (const f of req.files || []) {
    try {
      const r = await ingest(room, f, by);
      if (r.song) added.push(r.song);
      else if (r.existing) existing.push(r.existing);
      else skipped.push(r.skipped);
    } catch (e) {
      console.error('Upload failed', e);
      skipped.push(`${fixName(f.originalname)}: could not be saved`);
    } finally {
      fsp.rm(f.path, { force: true }).catch(() => {});
    }
  }
  // Every upload lands in the queue, including songs that were already in the library.
  const requeued = existing.filter((s) => !isQueuedOrPlaying(room, s.id));
  for (const s of [...added, ...requeued]) room.queue.push({ qid: hex(), songId: s.id, by });
  if (added.length || requeued.length) {
    normalize(room);
    persist(room);
    if (added.length) broadcast(room, { type: 'library', songs: room.library });
    broadcast(room, stateMsg(room));
    const n = added.length + requeued.length;
    const first = added[0] || requeued[0];
    broadcast(room, { type: 'activity', text: `${by} added ${n === 1 ? `“${first.title}”` : `${n} songs`} to the queue` });
    if (added.length) fillMissingCovers(room); // background: songs without embedded art get a cover shortly after
  }
  for (const s of existing) {
    skipped.push(`“${s.title}” was already in the library${requeued.includes(s) ? ', added it to the queue' : ' and is already queued'}`);
  }
  res.json({ added: added.length, queued: added.length + requeued.length, skipped });
}));

function serveRoomFile(sub) {
  return safe(async (req, res) => {
    const code = canonCode(req.params.code);
    const file = String(req.params.file);
    if (!validCode(code) || !FILE_RE.test(file)) return res.status(404).end();
    const local = await storage.localFile(fileKey(code, sub, file));
    if (!local) return res.status(404).end();
    res.sendFile(local, { maxAge: '365d', immutable: true }, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });
}
app.get('/media/:code/:file', serveRoomFile('files'));
app.get('/cover/:code/:file', serveRoomFile('covers'));

// ------------------------------------------------------------- websocket ----

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });

wss.on('connection', async (ws, req) => {
  const u = new URL(req.url, 'http://localhost');
  ws.pause(); // hold incoming messages until the room is loaded
  let room;
  try { room = await loadRoom(u.searchParams.get('room')); } catch (e) {
    console.error(e);
    send(ws, { type: 'error', error: 'The server could not load this room. Try again in a moment.' });
    return ws.close(1011, 'storage error');
  }
  ws.resume();
  const name = cleanText(u.searchParams.get('name'), 24);
  if (!room || !name) {
    send(ws, { type: 'error', error: room ? 'Please enter a name first.' : 'That room does not exist.' });
    return ws.close(4004, 'bad room');
  }

  const sid = cleanText(u.searchParams.get('sid'), 40);
  if (sid) {
    for (const old of room.clients) if (old.sid === sid) { room.clients.delete(old); old.ws.close(4000, 'replaced'); }
  }
  const client = {
    ws, id: hex(4), sid, cid: cleanText(u.searchParams.get('cid'), 40), name, lastSeen: Date.now(),
    device: cleanText(u.searchParams.get('device'), 30), listening: false,
    err: null, offset: 0, lat: 0, rtt: null, joinedAt: Date.now(), dbg: [],
  };
  room.clients.add(client);
  clearTimeout(room.emptyTimer);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  send(ws, { type: 'welcome', you: client.id, code: room.code });
  send(ws, { type: 'library', songs: room.library });
  send(ws, stateMsg(room));
  membersChanged(room, true);

  ws.on('message', (buf) => {
    client.lastSeen = Date.now();
    let m;
    try { m = JSON.parse(buf); } catch { return; }
    if (m.type === 'ping') {
      const t1 = now();
      return send(ws, { type: 'pong', t0: m.t0, t1, t2: now() }); // receive/send timestamps for NTP-style offset
    }
    if (m.type === 'ready') { readyToStart(room, client, Number(m.generation)); return; }
    if (m.type === 'status') {
      client.listening = !!m.listening;
      client.err = num(m.err);
      client.offset = num(m.offset) ?? 0;
      client.lat = num(m.lat) ?? 0;
      client.rtt = num(m.rtt);
      // Sync numbers for the debug report: the last ~3 minutes, one entry per status (every 2 s).
      if (m.dbg && typeof m.dbg === 'object' && JSON.stringify(m.dbg).length < 4000) {
        client.dbg.push({ at: new Date().toISOString(), ...m.dbg });
        if (client.dbg.length > 90) client.dbg.shift();
      }
      return membersChanged(room);
    }
    if (m.type === 'cmd') {
      try { command(room, client, m); } catch (e) { console.error('Command failed', m, e); }
    }
  });

  ws.on('close', () => {
    if (!room.clients.delete(client)) return; // already replaced by a newer connection
    if (room.deleted) return;
    membersChanged(room, true);
    if (room.clients.size === 0) {
      clearTimeout(room.emptyTimer);
      room.emptyTimer = setTimeout(() => {
        if (room.clients.size === 0 && (room.playback.playing || room.playback.preparing)) { pause(room); persist(room); }
      }, EMPTY_PAUSE_MS);
    }
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
  // Proxies (Cloudflare on Render) can keep a dead phone's connection answering pings, so also
  // drop anyone who hasn't sent a message in 90 s (phones in the background beat every 2 s).
  const cutoff = Date.now() - 90000;
  for (const room of rooms.values()) {
    for (const c of room.clients) if (c.lastSeen < cutoff) c.ws.terminate();
  }
}, 15000);

server.listen(PORT, HOST, () => {
  console.log(`LetItSync is listening on ${HOST}:${PORT}`);
  console.log(`Songs and rooms are stored in: ${storage.kind}${storage.kind === 'local disk' ? ` (${DATA_DIR})` : ''}`);
});
