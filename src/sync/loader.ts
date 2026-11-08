import type { Session, Track } from '../../shared/protocol.js';
interface Cached { url: string; bytes: number; used: number }
export class TrackLoader {
  private cache = new Map<string, Cached>();
  private pending = new Map<string, Promise<string>>();
  private abort = new AbortController();
  currentId: string | null = null;
  constructor(private session: Session) {}
  async load(track: Track): Promise<string> {
    const cached = this.cache.get(track.id);
    if (cached) { cached.used = performance.now(); return cached.url; }
    const existing = this.pending.get(track.id); if (existing) return existing;
    const promise = (async () => {
      const response = await fetch(`/api/rooms/${this.session.code}/audio/${track.id}`, {
        headers: { Authorization: `Bearer ${this.session.token}` }, signal: this.abort.signal
      });
      if (!response.ok) throw new Error('Could not download this track. Reconnect and try again.');
      const blob = await response.blob();
      if (!blob.size || blob.size !== track.bytes) throw new Error('The audio download was incomplete. Try again.');
      const url = URL.createObjectURL(blob);
      this.cache.set(track.id, { url, bytes: blob.size, used: performance.now() });
      this.prune(track.id);
      return url;
    })();
    this.pending.set(track.id, promise);
    try { return await promise; } finally { this.pending.delete(track.id); }
  }
  private prune(keep: string): void {
    let bytes = [...this.cache.values()].reduce((sum, c) => sum + c.bytes, 0);
    for (const [id, cached] of [...this.cache].sort((a, b) => a[1].used - b[1].used)) {
      if (this.cache.size <= 3 && bytes <= 150 * 1024 * 1024) break;
      if (id === keep || id === this.currentId) continue;
      URL.revokeObjectURL(cached.url); this.cache.delete(id); bytes -= cached.bytes;
    }
  }
  async preload(track: Track): Promise<void> { await this.load(track); }
  dispose(): void {
    this.abort.abort();
    for (const c of this.cache.values()) URL.revokeObjectURL(c.url);
    this.cache.clear();
  }
}
