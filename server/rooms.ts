import { createHash, randomBytes, randomUUID, randomInt } from 'node:crypto';
import type { WebSocket } from 'ws';
import { clamp, MAX_LATENCY_MS, normalizeCode, roomPosition } from '../shared/protocol.js';
import type { Action, ClientMessage, Listener, RoomSnapshot, ServerMessage, Session, Timeline } from '../shared/protocol.js';
import { now } from './clock.js';
import { ShuffleQueue } from './shuffle.js';
import { limits, PublicError, invitationCode } from './security.js';
import { Storage, type StoredMember, type StoredRoom, type StoredTrack } from './storage.js';

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
export function send(ws: WebSocket, data: ServerMessage | string): void {
  if (ws.bufferedAmount >= 512_000) { ws.terminate(); return; }
  if (ws.readyState === 1) {
    try {
      const payload = typeof data === 'string' ? data : JSON.stringify(data);
      if (Buffer.byteLength(payload) > 2_000_000) { ws.terminate(); return; }
      ws.send(payload, error => { if (error) ws.terminate(); });
    }
    catch { ws.terminate(); }
  }
}
interface Device extends Listener { socket: WebSocket | null; lastSeen: number; readyVersion: number; rttMs: number; watchListeners: boolean; reportAt: number | null; pingAt: number | null }
interface Barrier { version: number; participants: Set<string>; ready: Set<string> }
export class Room {
  devices = new Map<string, Device>();
  shuffle: ShuffleQueue;
  barrier: Barrier | null = null;
  private emptySince: number | null = null;
  constructor(public stored: StoredRoom, private storage: Storage, checkpoint = true) {
    for (const member of stored.members) member.expiresAt ??= Date.now() + limits.sessionHours * 3600_000;
    this.shuffle = new ShuffleQueue(stored.shuffle);
    // Monotonic timestamps belong to a process lifetime; restart always restores paused.
    this.stored.timeline = { ...stored.timeline, status: stored.timeline.trackId ? 'paused' : 'idle', anchorTime: now(), pauseAt: null, version: stored.timeline.version + 1 };
    if (checkpoint) this.persist();
  }
  get timeline(): Timeline { return this.stored.timeline; }
  get tracks(): StoredTrack[] { return this.stored.tracks; }
  get duration(): number { return this.tracks.find(t => t.id === this.timeline.trackId)?.duration ?? Infinity; }
  get ids(): string[] { return this.tracks.map(t => t.id); }
  persist(): void {
    this.stored.shuffle = this.shuffle.data;
    this.stored.updatedAt = Date.now();
    // Store a restart-safe checkpoint; live anchors remain on the process clock.
    this.storage.save({ ...this.stored, timeline: { ...this.timeline,
      position: roomPosition(this.timeline, now(), this.duration),
      status: this.timeline.trackId ? 'paused' : 'idle', anchorTime: 0, pauseAt: null } });
  }
  authenticate(token: string): StoredMember | undefined {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const tokenHash = hash(token);
    return this.stored.members.find(m => m.tokenHash === tokenHash && (m.expiresAt || 0) > Date.now());
  }
  member(name: string): Session {
    this.storage.assertMemberCapacity();
    const previous = this.stored.members, members = previous.filter(member => (member.expiresAt || 0) > Date.now());
    if (members.length >= 500) throw new PublicError('This room has reached its participant limit.');
    const token = randomBytes(32).toString('base64url');
    const member = { id: randomUUID(), name, tokenHash: hash(token), expiresAt: Date.now() + limits.sessionHours * 3600_000 };
    this.stored.members = [...members, member];
    try { this.persist(); } catch (error) { this.stored.members = previous; throw error; }
    return { code: this.stored.code, token, listenerId: member.id, name };
  }
  snapshot(): RoomSnapshot {
    return {
      code: this.stored.code, title: this.stored.title,
      tracks: this.tracks.map(({ filename: _f, artworkFilename: _a, ...track }) => track),
      timeline: { ...this.timeline }, shuffle: this.shuffle.data.enabled,
      history: [...this.shuffle.data.history], historyIndex: this.shuffle.data.cursor,
      playedIds: [...this.shuffle.data.played],
      queue: this.shuffle.upcoming(this.ids), nextTrackId: this.shuffle.peek(this.ids), serverTime: now(),
      listeners: this.listeners()
    };
  }
  private listeners(): Listener[] {
    const at = now();
    return [...this.devices.values()].filter(d => d.connected).map(d => ({
      id: d.id, name: d.name, connected: d.connected, active: d.active, ready: d.ready, latencyMs: d.latencyMs, autoDelayMs: d.autoDelayMs,
      driftMs: d.reportAt !== null && at - d.reportAt <= 2000 ? d.driftMs : null,
      pingMs: d.pingAt !== null && at - d.pingAt <= 2000 ? d.pingMs : null, syncState: d.syncState
    }));
  }
  broadcastDiagnostics(): void {
    const watchers = [...this.devices.values()].filter(d => d.connected && d.watchListeners && d.socket);
    if (!watchers.length) return;
    const message = JSON.stringify({ type: 'listeners', version: this.timeline.version,
      listeners: this.listeners().map(({ id, pingMs, driftMs, ready, syncState, autoDelayMs, latencyMs }) => ({ id, pingMs, driftMs, ready, syncState, autoDelayMs, latencyMs })) } satisfies ServerMessage);
    for (const d of watchers) send(d.socket!, message);
  }
  broadcast(): void {
    const message = JSON.stringify({ type: 'state', room: this.snapshot() } satisfies ServerMessage);
    for (const d of this.devices.values()) if (d.socket) send(d.socket, message);
  }
  attach(ws: WebSocket, token: string, latencyMs: number, active: boolean): Device {
    const member = this.authenticate(token);
    if (!member) throw new Error('Your room session expired. Join again.');
    const old = this.devices.get(member.id);
    if (!old?.connected && [...this.devices.values()].filter(d => d.connected).length >= 30) throw new Error('This room already has 30 connected devices.');
    this.pauseIfEmpty();
    this.emptySince = null;
    old?.socket?.close(4001, 'Connected in another tab');
    const d: Device = { id: member.id, name: member.name, socket: ws, connected: true, active,
      latencyMs: clamp(Number(latencyMs) || 0, 0, MAX_LATENCY_MS), ready: false, readyVersion: -1, rttMs: 200, driftMs: null, syncState: 'waiting', lastSeen: now(),
      pingMs: null, watchListeners: false, reportAt: null, pingAt: null, autoDelayMs: 0 };
    this.devices.set(d.id, d);
    this.barrier?.participants.delete(d.id); this.barrier?.ready.delete(d.id);
    if (active) this.barrier?.participants.add(d.id);
    send(ws, { type: 'joined', listenerId: d.id, room: this.snapshot() }); this.commitIfReady(); this.broadcast();
    return d;
  }
  detach(id: string, ws: WebSocket): void {
    const device = this.devices.get(id);
    if (!device || device.socket !== ws) return;
    device.connected = false; device.socket = null;
    if (![...this.devices.values()].some(d => d.connected)) this.emptySince ??= now();
    this.barrier?.participants.delete(id);
    this.commitIfReady(); this.broadcast();
  }
  addTracks(tracks: StoredTrack[]): void {
    const limit = Number(process.env.MAX_ROOM_MB || (this.storage.cloud ? 200 : 2048)) * 1024 * 1024;
    if (this.tracks.length + tracks.length > 500 || [...this.tracks, ...tracks].reduce((sum, track) => sum + track.bytes + (track.artworkBytes || 0), 0) > limit) {
      throw new Error('The room filled up during this upload. Try a smaller batch.');
    }
    const previousTracks = this.stored.tracks, previousShuffle = structuredClone(this.shuffle.data);
    this.stored.tracks = [...previousTracks, ...tracks]; this.shuffle.add(tracks.map(t => t.id));
    try { this.persist(); }
    catch { this.stored.tracks = previousTracks; this.shuffle = new ShuffleQueue(previousShuffle); this.stored.shuffle = this.shuffle.data; throw new Error('Room storage is unavailable.'); }
    this.broadcast();
  }
  updateDevice(id: string, active: boolean, latencyMs: number): void {
    const d = this.devices.get(id); if (!d) return;
    const delay = clamp(Number(latencyMs) || 0, 0, MAX_LATENCY_MS);
    if (d.active === active && d.latencyMs === delay) return;
    d.active = active; d.latencyMs = delay;
    if (!d.active) this.barrier?.participants.delete(id);
    else if (d.connected) this.barrier?.participants.add(id);
    this.commitIfReady(); this.broadcast();
  }
  removeTrack(id: string): void {
    const track = this.tracks.find(track => track.id === id);
    if (!track) throw new Error('This song has already been removed.');
    const restore = this.removalRollback();
    this.stored.tracks = this.tracks.filter(track => track.id !== id);
    this.shuffle.removeFromLibrary(id);
    this.stored.pendingDeletes ??= [];
    this.stored.pendingDeletes.push({ filename: track.filename, bytes: track.bytes });
    if (track.artworkFilename) this.stored.pendingDeletes.push({ filename: track.artworkFilename, bytes: track.artworkBytes || 0 });
    if (this.timeline.trackId === id) {
      this.barrier = null;
      this.stored.timeline = { trackId: null, position: 0, status: 'idle', anchorTime: now(), pauseAt: null, version: this.timeline.version + 1 };
      for (const device of this.devices.values()) device.ready = false;
    }
    try { this.persist(); } catch (error) { restore(); throw error; } this.broadcast();
  }
  removeAllTracks(): number {
    const tracks = [...this.tracks];
    if (!tracks.length) return 0;
    const restore = this.removalRollback();
    this.stored.pendingDeletes ??= [];
    for (const track of tracks) {
      this.stored.pendingDeletes.push({ filename: track.filename, bytes: track.bytes });
      if (track.artworkFilename) this.stored.pendingDeletes.push({ filename: track.artworkFilename, bytes: track.artworkBytes || 0 });
    }
    this.stored.tracks = [];
    this.shuffle.reset([]); this.barrier = null;
    this.stored.timeline = { trackId: null, position: 0, status: 'idle', anchorTime: now(), pauseAt: null, version: this.timeline.version + 1 };
    for (const device of this.devices.values()) device.ready = false;
    try { this.persist(); } catch (error) { restore(); throw error; } this.broadcast();
    return tracks.length;
  }
  private removalRollback(): () => void {
    const tracks = this.stored.tracks, timeline = this.timeline, barrier = this.barrier;
    const shuffle = structuredClone(this.shuffle.data), deletes = this.stored.pendingDeletes ? [...this.stored.pendingDeletes] : undefined;
    const readiness = [...this.devices.values()].map(device => [device, device.ready] as const);
    return () => {
      this.stored.tracks = tracks; this.stored.timeline = timeline; this.barrier = barrier;
      this.shuffle = new ShuffleQueue(shuffle); this.stored.shuffle = this.shuffle.data; this.stored.pendingDeletes = deletes;
      for (const [device, ready] of readiness) device.ready = ready;
    };
  }
  prepare(trackId: string, position: number): void {
    const track = this.tracks.find(t => t.id === trackId);
    if (!track) throw new Error('Choose a song from the library first.');
    const version = this.timeline.version + 1;
    this.stored.timeline = { trackId, position: clamp(position, 0, Math.max(0, track.duration - .05)), status: 'preparing', anchorTime: now(), version, pauseAt: null };
    if (![...this.devices.values()].some(d => d.connected)) this.emptySince ??= now();
    const listeners = [...this.devices.values()].filter(d => d.connected && d.active);
    for (const d of this.devices.values()) { d.ready = false; d.driftMs = null; d.syncState = 'waiting'; }
    this.barrier = { version, participants: new Set(listeners.map(d => d.id)), ready: new Set() };
    this.persist(); this.broadcast(); this.commitIfReady();
  }
  private commitIfReady(): void {
    const barrier = this.barrier;
    if (!barrier || barrier.version !== this.timeline.version) return;
    const ready = [...barrier.participants].filter(id => barrier.ready.has(id)).map(id => this.devices.get(id)!)
      .filter(device => device?.connected && device.active);
    if (!ready.length) return;
    // One ready listener can start. Late devices catch up without rescheduling the room.
    const rtt = Math.max(...ready.map(device => device.rttMs));
    const outputDelay = Math.max(...ready.map(device => Math.min(MAX_LATENCY_MS, device.latencyMs + device.autoDelayMs)));
    this.stored.timeline = { ...this.timeline, status: 'playing', anchorTime: now() + outputDelay + Math.max(100, Math.ceil(rtt * 2)), pauseAt: null };
    this.barrier = null; this.persist(); this.broadcast();
  }
  ready(id: string, version: number, trackId: string, rttMs = 200): void {
    if (version !== this.timeline.version || trackId !== this.timeline.trackId) return;
    const d = this.devices.get(id); if (!d || d.readyVersion === version) return;
    d.ready = true; d.readyVersion = version;
    d.rttMs = Number.isFinite(rttMs) ? clamp(rttMs, 0, 2000) : 200;
    this.barrier?.ready.add(id); this.commitIfReady(); this.broadcast();
  }
  action(action: Action, message: Extract<ClientMessage, { type: 'action' }>): void {
    if (['enqueue', 'enqueue-all', 'enqueue-played', 'mark-played', 'mark-all-played', 'mark-queue-played'].includes(action)) {
      if ((action === 'enqueue' || action === 'mark-played') && !this.ids.includes(message.trackId!)) throw new Error('This song is no longer in the library.');
      const active = this.timeline.status === 'playing' || this.timeline.status === 'preparing';
      if (action === 'mark-played' || action === 'mark-all-played' || action === 'mark-queue-played') {
        this.shuffle.markPlayed(action === 'mark-played' ? [message.trackId!] : action === 'mark-queue-played'
          ? this.shuffle.upcoming(this.ids) : this.ids.filter(id => !this.shuffle.data.played.includes(id)));
      } else {
        const requested = action === 'enqueue' ? [message.trackId!] : action === 'enqueue-played'
          ? this.ids.filter(id => this.shuffle.data.played.includes(id)) : this.ids;
        if (action === 'enqueue' && active && message.trackId === this.timeline.trackId) throw new Error('This song is currently playing. Queue it again after it finishes.');
        const ids = requested.filter(id => !active || id !== this.timeline.trackId);
        this.shuffle.enqueue(ids);
        if (!active && this.timeline.trackId && ids.includes(this.timeline.trackId)) {
          this.barrier = null;
          this.stored.timeline = { trackId: null, position: 0, status: 'idle', anchorTime: now(), pauseAt: null, version: this.timeline.version + 1 };
          for (const device of this.devices.values()) device.ready = false;
        }
      }
      this.persist(); this.broadcast(); return;
    }
    if (action === 'remove-queue') {
      if (typeof message.trackId !== 'string') throw new Error('Choose a song to remove.');
      this.shuffle.removeFromQueue(message.trackId, this.ids); this.persist(); this.broadcast(); return;
    }
    if (action === 'reset-queue') {
      if (this.timeline.status === 'playing' || this.timeline.status === 'preparing' || this.shuffle.peek(this.ids)) {
        throw new Error('Wait until the queue finishes before restoring all songs.');
      }
      if (!this.tracks.length) throw new Error('Add music to the library first.');
      this.shuffle.reset(this.ids); this.barrier = null;
      this.stored.timeline = { trackId: null, position: 0, status: 'idle', anchorTime: now(), pauseAt: null, version: this.timeline.version + 1 };
      this.persist(); this.broadcast(); return;
    }
    if (action === 'shuffle') {
      this.shuffle.toggle(Boolean(message.enabled), this.ids); this.persist(); this.broadcast(); return;
    }
    if (action === 'pause') {
      if (this.timeline.status !== 'playing' && this.timeline.status !== 'preparing') return;
      const at = now();
      this.barrier = null;
      this.stored.timeline = { ...this.timeline, position: roomPosition(this.timeline, at, this.duration),
        version: this.timeline.version + 1, status: 'paused', anchorTime: at, pauseAt: null };
      this.persist(); this.broadcast(); return;
    }
    if (action === 'play') {
      if (this.timeline.status === 'playing' && this.timeline.pauseAt === null) return;
      const position = roomPosition(this.timeline, now(), this.duration);
      const finished = Boolean(this.timeline.trackId) && position >= this.duration;
      const id = !this.timeline.trackId || finished ? this.nextOrLoop() : this.timeline.trackId;
      if (id) this.prepare(id, finished ? 0 : position);
      else throw new Error('The queue is empty. Queue all songs again, add music, or choose a song from the library.');
      return;
    }
    if (action === 'seek') {
      if (!Number.isFinite(message.position)) throw new Error('Invalid seek position.');
      if (!this.timeline.trackId) return;
      if (this.timeline.status === 'paused') {
        this.stored.timeline = { ...this.timeline, position: clamp(message.position!, 0, this.duration), version: this.timeline.version + 1, anchorTime: now() };
        this.persist(); this.broadcast();
      } else this.prepare(this.timeline.trackId, message.position!);
      return;
    }
    let id: string | null = null;
    if (action === 'next') id = this.shuffle.next(this.ids);
    if (action === 'previous') id = this.shuffle.previous();
    if (action === 'select') {
      if (!this.ids.includes(message.trackId!)) throw new Error('This song is not in the room.');
      id = this.shuffle.select(message.trackId!, this.ids);
    }
    if (id) this.prepare(id, 0);
  }
  // Next song, or when the queue is finished, the played songs reshuffled so the room keeps going.
  private nextOrLoop(): string | null {
    const id = this.shuffle.next(this.ids);
    if (id) return id;
    this.shuffle.refillFromPlayed(this.ids, this.timeline.trackId);
    return this.shuffle.next(this.ids);
  }
  private pauseIfEmpty(): void {
    if (this.emptySince !== null && now() - this.emptySince >= 10_000) {
      this.action('pause', { type: 'action', action: 'pause', version: this.timeline.version });
    }
  }
  tick(): void {
    this.pauseIfEmpty();
    if (this.timeline.pauseAt !== null && now() >= this.timeline.pauseAt) {
      const position = roomPosition(this.timeline, this.timeline.pauseAt, this.duration);
      this.stored.timeline = { ...this.timeline, position, status: 'paused', anchorTime: now(), pauseAt: null };
      this.persist(); this.broadcast();
    } else if (this.timeline.status === 'playing' && now() >= this.timeline.anchorTime && roomPosition(this.timeline, now()) >= this.duration) {
      const id = this.nextOrLoop();
      if (id) this.prepare(id, 0);
      else {
        this.stored.timeline = { ...this.timeline, position: this.duration, status: 'paused', anchorTime: now(),
          pauseAt: null, version: this.timeline.version + 1 };
        this.persist(); this.broadcast();
      }
    }
  }
  shutdown(): void {
    this.barrier = null;
    this.stored.timeline = { ...this.timeline, position: roomPosition(this.timeline, now(), this.duration), status: this.timeline.trackId ? 'paused' : 'idle', pauseAt: null };
    this.persist();
  }
}

export class Rooms {
  all = new Map<string, Room>();
  constructor(public storage: Storage) { for (const r of storage.load()) this.all.set(r.code, new Room(r, storage)); }
  create(name: string, customCode: string, title: string): Session {
    if (this.all.size >= limits.rooms) throw new PublicError('Room capacity reached. Please contact the server owner.');
    let code = invitationCode(customCode, true);
    if (!code) do { code = randomInt(36 ** 8).toString(36).padStart(8, '0').toUpperCase(); } while (this.all.has(code));
    if (this.all.has(code)) throw new PublicError('That room code is already taken. Choose another.');
    const room = new Room({ code, title: title.trim().slice(0, 60) || `${name}'s listening room`, tracks: [], members: [],
      timeline: { version: 0, trackId: null, status: 'idle', position: 0, anchorTime: now(), pauseAt: null },
      shuffle: { enabled: false, history: [], cursor: -1, pool: [], played: [] }, updatedAt: Date.now() }, this.storage, false);
    const session = room.member(name); this.all.set(code, room); return session;
  }
  get(code: string): Room | undefined { return this.all.get(normalizeCode(code)); }
}
