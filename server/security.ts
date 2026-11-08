import { isIP } from 'node:net';
import { createRequire } from 'node:module';
import type { IncomingMessage } from 'node:http';
import type { ClientMessage } from '../shared/protocol.js';

export function envNumber(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  return value;
}
export const limits = {
  rooms: envNumber('MAX_ROOMS', 1000, 1, 5000), connections: envNumber('MAX_CONNECTIONS', 300, 10, 2000),
  uploads: envNumber('MAX_UPLOADS', 2, 1, 4), batchMB: envNumber('MAX_UPLOAD_BATCH_MB', 200, 1, 2048),
  uploadsPerIP: envNumber('MAX_UPLOADS_PER_IP', 1, 1, 4), uploadSeconds: envNumber('UPLOAD_TIMEOUT_SECONDS', 300, 60, 900),
  sessionHours: envNumber('SESSION_TTL_HOURS', 168, 1, 2160),
  tracks: envNumber('MAX_TRACKS_TOTAL', 5000, 500, 50_000), members: envNumber('MAX_MEMBERS_TOTAL', 10_000, 500, 100_000)
};
export function safeFilename(value: string): string {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(mp3|m4a|mp4|aac|wav|ogg|oga|flac|aiff|aif|opus|webm|png|jpg|webp)$/.test(value)) throw new Error('Invalid storage object name.');
  return value;
}
export function publicOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('APP_ORIGIN must be a valid public root URL.'); }
  if (!/^[a-z0-9.\-]+$/.test(url.hostname)) throw new Error('APP_ORIGIN must use a valid public hostname.');
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || !['http:', 'https:'].includes(url.protocol)) throw new Error('APP_ORIGIN must be a public root URL.');
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') throw new Error('Production APP_ORIGIN must use HTTPS.');
  return url.origin;
}
export function configuredOrigin(port: number): string {
  const primary = process.env.APP_ORIGIN, legacy = process.env.PUBLIC_URL;
  if (process.env.NODE_ENV === 'production' && !primary && !legacy) throw new Error('Set APP_ORIGIN to your public HTTPS root URL (PUBLIC_URL is a compatibility alias).');
  if (primary && legacy && publicOrigin(primary) !== publicOrigin(legacy)) throw new Error('APP_ORIGIN and PUBLIC_URL must specify the same origin.');
  return publicOrigin(primary || legacy || `http://localhost:${port}`);
}
export function validRange(value: string | undefined, bytes: number): boolean {
  if (value === undefined) return true;
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/.exec(value);
  if (!match || (!match[1] && !match[2]) || bytes <= 0) return false;
  const start = match[1] ? Number(match[1]) : null, end = match[2] ? Number(match[2]) : null;
  if ((start !== null && !Number.isSafeInteger(start)) || (end !== null && !Number.isSafeInteger(end))) return false;
  return start === null ? end !== null && end > 0 : start < bytes && (end === null || end >= start);
}
export function requestAllowed(host: string | undefined, origin: string | undefined, allowed: Set<string>): boolean {
  if (!host || ![...allowed].some(value => new URL(value).host === host.toLowerCase())) return false;
  if (origin === undefined) return true; // Non-browser API clients still require a bearer token.
  try { return allowed.has(new URL(origin).origin) && new URL(origin).origin === origin; } catch { return false; }
}
export function proxyTrust(): false | string[] {
  if (!process.env.TRUST_PROXY) return false;
  const values = process.env.TRUST_PROXY.split(',').map(value => value.trim());
  for (const value of values) {
    const [ip, prefix] = value.split('/'); const family = isIP(ip);
    if (value.split('/').length > 2 || !family || (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) === 0 || Number(prefix) > (family === 4 ? 32 : 128)))) throw new Error('TRUST_PROXY requires trusted proxy IP addresses/CIDRs, not a hop count or universal range.');
  }
  return values;
}
const proxyAddress = createRequire(import.meta.url)('proxy-addr') as (request: IncomingMessage, trust: (address: string, hop: number) => boolean) => string;
export function clientAddress(request: IncomingMessage, trust: (address: string, hop: number) => boolean): string {
  const address = proxyAddress(request, trust);
  return isIP(address) ? address : request.socket.remoteAddress || 'unknown';
}
export class PublicError extends Error {}
export function invitationCode(value: unknown, optional = false): string {
  if (value === undefined && optional) return '';
  if (typeof value !== 'string' || value.length > 32 || /[^ A-Za-z0-9]/.test(value)) throw new PublicError('Room codes contain 3–8 letters or numbers.');
  const code = value.trim().toUpperCase();
  if (!(optional && !code) && !/^[A-Z0-9]{3,8}$/.test(code)) throw new PublicError('Room codes contain 3–8 letters or numbers.');
  return code;
}
export class FixedWindowLimiter {
  private entries = new Map<string, { count: number; until: number }>();
  constructor(private budget: number, private windowMs: number, private capacity = 10_000) {}
  sweep(at = Date.now()): void { for (const [key, entry] of this.entries) if (entry.until <= at) this.entries.delete(key); }
  take(key: string, at = Date.now()): boolean {
    let entry = this.entries.get(key);
    if (!entry || entry.until <= at) {
      if (this.entries.size >= this.capacity) this.sweep(at);
      if (!entry && this.entries.size >= this.capacity) return false;
      entry = { count: 0, until: at + this.windowMs }; this.entries.set(key, entry);
    }
    return ++entry.count <= this.budget;
  }
}
const uuid = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const finite = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const integer = (value: unknown) => finite(value) && Number.isSafeInteger(value);
const actions = new Set(['play', 'pause', 'seek', 'next', 'previous', 'shuffle', 'select', 'remove-queue', 'reset-queue', 'enqueue', 'enqueue-all', 'enqueue-played', 'mark-played', 'mark-all-played', 'mark-queue-played']);
const messageFields = new Map(Object.entries({
  join: ['type', 'code', 'token', 'latencyMs', 'active'], ping: ['type', 'id', 'sent'], 'get-state': ['type'],
  ready: ['type', 'version', 'trackId', 'rttMs'], device: ['type', 'active', 'latencyMs'], report: ['type', 'driftMs', 'state', 'ready', 'pingMs', 'watchListeners', 'version', 'autoDelayMs', 'latencyMs']
}).map(([type, fields]) => [type, new Set(fields)]));
const actionFields = new Map([...actions].map(action => [action, new Set(['type', 'action', 'version',
  ...(action === 'seek' ? ['position'] : action === 'shuffle' ? ['enabled'] : ['select', 'enqueue', 'mark-played', 'remove-queue'].includes(action) ? ['trackId'] : [])])]));
export function validateMessage(value: unknown): ClientMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid message.');
  const message = value as Record<string, unknown>;
  const fields = message.type === 'action' ? actionFields.get(message.action as string) : messageFields.get(message.type as string);
  if (!fields || Object.keys(message).some(key => !fields.has(key))) throw new Error('Invalid message.');
  let valid = false;
  switch (message.type) {
    case 'join': valid = typeof message.code === 'string' && /^[A-Za-z0-9]{3,8}$/.test(message.code) && typeof message.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(message.token) && typeof message.active === 'boolean' && finite(message.latencyMs, 0, 2000); break;
    case 'ping': valid = integer(message.id) && finite(message.sent); break;
    case 'get-state': valid = Object.keys(message).length === 1; break;
    case 'ready': valid = integer(message.version) && uuid(message.trackId) && (message.rttMs === undefined || finite(message.rttMs, 0, 2000)); break;
    case 'device': valid = typeof message.active === 'boolean' && finite(message.latencyMs, 0, 2000); break;
    case 'report': valid = (message.driftMs === null || finite(message.driftMs, -60_000, 60_000)) && typeof message.state === 'string' && message.state.length <= 40 && typeof message.ready === 'boolean'
      && (message.pingMs === undefined || message.pingMs === null || finite(message.pingMs, 0, 60_000))
      && (message.watchListeners === undefined || typeof message.watchListeners === 'boolean')
      && (message.version === undefined || integer(message.version))
      && (message.autoDelayMs === undefined || finite(message.autoDelayMs, 0, 500))
      && (message.latencyMs === undefined || finite(message.latencyMs, 0, 2000)); break;
    case 'action': valid = typeof message.action === 'string' && actions.has(message.action) && integer(message.version)
      && (!['select', 'enqueue', 'mark-played', 'remove-queue'].includes(message.action) || uuid(message.trackId))
      && (message.action !== 'seek' || finite(message.position, 0, 86400))
      && (message.action !== 'shuffle' || typeof message.enabled === 'boolean'); break;
  }
  if (!valid) throw new Error('Invalid message.');
  return value as ClientMessage;
}
