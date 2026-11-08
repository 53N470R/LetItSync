import type { Action, ClientMessage, Listener, RoomSnapshot, ServerMessage, Session } from '../../shared/protocol.js';
import { ServerClock } from './clock.js';
export class RoomConnection {
  clock = new ServerClock();
  room: RoomSnapshot | null = null;
  connected = false;
  pingMs: number | null = null;
  private pingAt = -Infinity;
  private watchListeners = false;
  onRoom: (room: RoomSnapshot) => void = () => {};
  onListeners: (listeners: Listener[]) => void = () => {};
  onConnection: (connected: boolean) => void = () => {};
  onClock: () => void = () => {};
  onError: (message: string) => void = () => {};
  onExpired: () => void = () => {};
  private ws: WebSocket | null = null;
  private disposed = false;
  private retries = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pinger: ReturnType<typeof setInterval> | null = null;
  private pingId = 0;
  private lastPingAt = -Infinity;
  private pendingPings = new Map<number, number>();
  private active = false;
  private latencyMs = 0;
  constructor(public session: Session) {}
  connect(): void {
    if (this.disposed) return;
    this.clock.reset(); this.pendingPings.clear(); this.lastPingAt = -Infinity;
    this.pingMs = null;
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      if (this.disposed || this.ws !== ws) return;
      this.send({ type: 'join', code: this.session.code, token: this.session.token, active: this.active, latencyMs: this.latencyMs });
    };
    ws.onmessage = event => {
      if (this.disposed || this.ws !== ws) return;
      let message: ServerMessage;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.type === 'sync-tick') { if (this.connected) this.ping(); return; }
      if (message.type === 'pong') {
        const sent = this.pendingPings.get(message.id);
        if (sent === undefined) return;
        this.pendingPings.delete(message.id);
        const received = performance.now();
        const rtt = received - sent - Math.max(0, message.serverTime - message.received);
        if (Number.isFinite(rtt) && rtt >= 0) { this.pingMs = rtt; this.pingAt = received; }
        this.clock.record(sent, received, message.received, message.serverTime); this.onClock(); return;
      }
      if (message.type === 'error') {
        this.onError(message.message);
        if (!message.recoverable) { this.disposed = true; ws.close(); this.onExpired(); }
        return;
      }
      if (message.type === 'listeners') {
        if (!this.watchListeners || !this.room || message.version !== this.room.timeline.version) return;
        const updates = new Map(message.listeners.map(listener => [listener.id, listener]));
        const listeners = this.room.listeners.map(listener => ({ ...listener, ...updates.get(listener.id) }));
        this.room = { ...this.room, listeners };
        this.onListeners(listeners);
        return;
      }
      if (message.type === 'joined') {
        this.connected = true; this.retries = 0; this.onConnection(true);
        this.refreshClock();
      }
      if (message.type === 'joined' || message.type === 'state' || message.type === 'stale') {
        // A restarted authority can restore an older checkpoint; the fresh join starts its version scope.
        if (message.type === 'joined' || !this.room || message.room.timeline.version >= this.room.timeline.version) {
          this.room = message.room; this.onRoom(message.room);
        }
        if (message.type === 'stale') this.onError('The room changed while you were acting. The player is now up to date.');
      }
    };
    ws.onerror = () => {};
    ws.onclose = event => {
      if (this.ws !== ws) return;
      this.connected = false; this.onConnection(false);
      this.pingMs = null;
      if (this.pinger) clearInterval(this.pinger);
      if (event.code === 4001) { this.disposed = true; this.onError('This session is now playing in another tab.'); this.onExpired(); }
      if (!this.disposed) this.timer = setTimeout(() => this.connect(), Math.min(15_000, 500 * 2 ** this.retries++) + Math.random() * 300);
    };
  }
  private ping(): void {
    const sent = performance.now();
    // Coalesce server ticks with the local fallback instead of running two ping loops.
    if (!this.connected || sent - this.lastPingAt < 95) return;
    this.lastPingAt = sent; const id = ++this.pingId;
    for (const [key, time] of this.pendingPings) if (sent - time > 10_000) this.pendingPings.delete(key);
    this.pendingPings.set(id, sent); this.send({ type: 'ping', id, sent });
  }
  refreshClock(): void {
    if (!this.connected || this.disposed) return;
    if (this.pinger) clearInterval(this.pinger);
    this.ping();
    this.pinger = setInterval(() => this.ping(), 100);
  }
  send(message: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    if (message.type === 'report' && !this.connected) return false;
    const payload = message.type === 'report' ? { ...message, watchListeners: this.watchListeners,
      pingMs: performance.now() - this.pingAt <= 2000 ? this.pingMs : null, version: this.room?.timeline.version, latencyMs: this.latencyMs } : message;
    this.ws.send(JSON.stringify(payload)); return true;
  }
  setListenerUpdates(enabled: boolean): void { this.watchListeners = enabled; }
  action(action: Action, extra: { position?: number; trackId?: string; enabled?: boolean } = {}): void {
    if (!this.room || !this.connected) { this.onError('Reconnecting to your room. Try again once connected.'); return; }
    this.send({ type: 'action', action, version: this.room.timeline.version, ...extra });
  }
  device(active: boolean, latencyMs: number, announce = true): void {
    this.active = active; this.latencyMs = latencyMs;
    if (announce) this.send({ type: 'device', active, latencyMs });
  }
  recover(resetClock = false): void {
    if (this.connected) {
      if (resetClock) { this.clock.reset(); this.pendingPings.clear(); this.lastPingAt = -Infinity; }
      this.refreshClock(); this.send({ type: 'get-state' });
    }
    else if (!this.disposed && this.ws?.readyState !== WebSocket.CONNECTING) {
      if (this.timer) clearTimeout(this.timer); this.connect();
    }
  }
  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.pinger) clearInterval(this.pinger);
    this.ws?.close();
  }
}
