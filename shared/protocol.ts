export type PlaybackStatus = 'idle' | 'preparing' | 'playing' | 'paused';
export interface Track {
  id: string; title: string; artist: string; album: string; duration: number;
  bytes: number; mime: string; artwork: string | null; uploadedBy: string;
}
export interface Timeline {
  version: number; trackId: string | null; status: PlaybackStatus;
  position: number; anchorTime: number; pauseAt: number | null;
}
export interface Listener {
  id: string; name: string; connected: boolean; active: boolean;
  ready: boolean; latencyMs: number; autoDelayMs: number; driftMs: number | null; syncState: string; pingMs: number | null;
}
export type ListenerDiagnostics = Pick<Listener, 'id' | 'pingMs' | 'driftMs' | 'ready' | 'syncState' | 'autoDelayMs' | 'latencyMs'>;
export interface RoomSnapshot {
  code: string; title: string; tracks: Track[]; timeline: Timeline;
  listeners: Listener[]; shuffle: boolean; history: string[]; historyIndex: number; playedIds: string[];
  queue: string[]; nextTrackId: string | null; serverTime: number;
}
export type Action = 'play' | 'pause' | 'seek' | 'next' | 'previous' | 'shuffle' | 'select' | 'remove-queue' | 'reset-queue' | 'enqueue' | 'enqueue-all' | 'enqueue-played' | 'mark-played' | 'mark-all-played' | 'mark-queue-played';
export type ClientMessage =
  | { type: 'join'; code: string; token: string; latencyMs: number; active: boolean }
  | { type: 'ping'; id: number; sent: number }
  | { type: 'get-state' }
  | { type: 'ready'; version: number; trackId: string; rttMs?: number }
  | { type: 'action'; action: Action; version: number; position?: number; trackId?: string; enabled?: boolean }
  | { type: 'device'; active: boolean; latencyMs: number }
  | { type: 'report'; driftMs: number | null; state: string; ready: boolean; pingMs?: number | null; watchListeners?: boolean; version?: number; autoDelayMs?: number; latencyMs?: number };
export type ServerMessage =
  | { type: 'sync-tick' }
  | { type: 'joined'; listenerId: string; room: RoomSnapshot }
  | { type: 'state'; room: RoomSnapshot }
  | { type: 'listeners'; version: number; listeners: ListenerDiagnostics[] }
  | { type: 'pong'; id: number; sent: number; received: number; serverTime: number }
  | { type: 'error'; message: string; recoverable: boolean }
  | { type: 'stale'; room: RoomSnapshot };
export interface Session { code: string; token: string; listenerId: string; name: string }

export function roomPosition(t: Timeline, now: number, duration = Infinity): number {
  const end = t.pauseAt === null ? now : Math.min(now, t.pauseAt);
  const elapsed = t.status === 'playing' ? Math.max(0, end - t.anchorTime) / 1000 : 0;
  return Math.max(0, Math.min(duration, t.position + elapsed));
}
export function pipelineStart(anchorTime: number, latencyMs: number): number {
  return anchorTime - Math.max(0, latencyMs);
}
export function audiblePosition(localPosition: number, latencyMs: number, rate = 1): number {
  return localPosition - Math.max(0, latencyMs) * rate / 1000;
}
export function normalizeCode(code: string): string { return code.trim().toUpperCase(); }
export function validCode(code: string): boolean { return /^[A-Z0-9]{3,8}$/.test(code); }
export const MAX_LATENCY_MS = 2000;
export const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
