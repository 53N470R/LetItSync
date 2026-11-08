import { randomInt } from 'node:crypto';

export interface ShuffleData { enabled: boolean; history: string[]; cursor: number; pool: string[]; played: string[]; reserve?: string[]; excluded?: string[]; playedStateVersion?: number }
export class ShuffleQueue {
  data: ShuffleData;
  constructor(data?: ShuffleData) {
    this.data = data ?? { enabled: false, history: [], cursor: -1, pool: [], played: [] };
    // Migrate old history/exclusions once; later restarts preserve intentional requeues.
    this.data.played = [...new Set(this.data.playedStateVersion === 1 ? this.data.played : [...this.data.played, ...this.data.history, ...(this.data.excluded || [])])];
    this.data.playedStateVersion = 1;
    this.data.excluded ??= [];
    this.data.pool = [...new Set(this.data.pool)].filter(id => !this.data.played.includes(id) && !this.data.excluded?.includes(id));
    this.data.reserve = [];
    this.boundHistory();
  }
  get current(): string | null { return this.data.history[this.data.cursor] ?? null; }
  add(ids: string[]): void {
    for (const id of ids) if (!this.data.pool.includes(id) && !this.data.played.includes(id) && !this.data.excluded?.includes(id)) {
      const at = this.data.enabled ? randomInt(this.data.pool.length + 1) : this.data.pool.length;
      this.data.pool.splice(at, 0, id);
    }
  }
  private shuffled(ids: string[]): string[] {
    const result = [...ids];
    for (let i = result.length - 1; i > 0; i--) {
      const j = randomInt(i + 1); [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  }
  toggle(enabled: boolean, allIds: string[]): void {
    this.reconcile(allIds);
    this.data.enabled = enabled;
    this.data.reserve = [];
    this.data.pool = enabled ? this.shuffled(this.data.pool) : allIds.filter(id => this.data.pool.includes(id));
  }
  private reconcile(ids: string[]): void {
    const available = new Set(ids);
    const played = new Set(this.data.played);
    this.data.pool = [...new Set(this.data.pool)].filter(id => available.has(id) && !played.has(id) && !this.data.excluded?.includes(id));
    this.add(ids.filter(id => !played.has(id)));
  }
  peek(ids: string[]): string | null {
    this.reconcile(ids);
    return this.data.history[this.data.cursor + 1] ?? this.data.pool[0] ?? null;
  }
  next(ids: string[]): string | null {
    this.reconcile(ids);
    if (this.data.cursor + 1 < this.data.history.length) return this.data.history[++this.data.cursor];
    const id = this.data.pool.shift();
    if (!id) return null;
    this.data.played.push(id);
    this.data.history.splice(this.data.cursor + 1);
    this.data.history.push(id); this.data.cursor = this.data.history.length - 1;
    this.boundHistory();
    return id;
  }
  previous(): string | null {
    if (this.data.cursor > 0) this.data.cursor--;
    return this.current;
  }
  select(id: string, allIds: string[]): string {
    this.data.excluded = this.data.excluded?.filter(trackId => trackId !== id);
    this.data.pool = this.data.pool.filter(trackId => trackId !== id);
    if (!this.data.played.includes(id)) this.data.played.push(id);
    if (id === this.current) return id;
    this.data.history.splice(this.data.cursor + 1);
    this.data.reserve = [];
    this.data.history.push(id); this.data.cursor++;
    this.boundHistory();
    if (!this.data.enabled) {
      const at = allIds.indexOf(id);
      const order = [...allIds.slice(at + 1), ...allIds.slice(0, at)];
      this.data.pool.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    }
    return id;
  }
  upcoming(ids: string[]): string[] {
    this.peek(ids);
    return [...this.data.history.slice(this.data.cursor + 1), ...this.data.pool];
  }
  private boundHistory(): void {
    const excess = this.data.history.length - 2000;
    if (excess > 0) { this.data.history.splice(0, excess); this.data.cursor -= excess; }
  }
  removeFromQueue(id: string, ids: string[]): void {
    this.reconcile(ids);
    if (!this.upcoming(ids).includes(id)) throw new Error('This song is no longer in the queue.');
    this.data.history = this.data.history.filter((trackId, index) => index <= this.data.cursor || trackId !== id);
    this.data.pool = this.data.pool.filter(trackId => trackId !== id);
    this.data.excluded = [...new Set([...(this.data.excluded || []), id])];
  }
  enqueue(ids: string[]): void {
    const requested = new Set(ids);
    this.data.history = this.data.history.filter((id, index) => index <= this.data.cursor || !requested.has(id));
    this.data.played = this.data.played.filter(id => !requested.has(id));
    this.data.excluded = this.data.excluded?.filter(id => !requested.has(id));
    this.add(ids);
  }
  markPlayed(ids: string[]): void {
    const requested = new Set(ids);
    this.data.history = this.data.history.filter((id, index) => index <= this.data.cursor || !requested.has(id));
    this.data.pool = this.data.pool.filter(id => !requested.has(id));
    this.data.excluded = this.data.excluded?.filter(id => !requested.has(id));
    this.data.played = [...new Set([...this.data.played, ...ids])];
  }
  removeFromLibrary(id: string): void {
    const before = this.data.history.slice(0, this.data.cursor + 1).filter(trackId => trackId !== id);
    this.data.history = this.data.history.filter(trackId => trackId !== id);
    this.data.cursor = before.length - 1;
    this.data.pool = this.data.pool.filter(trackId => trackId !== id);
    this.data.played = this.data.played.filter(trackId => trackId !== id);
    this.data.excluded = this.data.excluded?.filter(trackId => trackId !== id);
  }
  // The queue ran out: every played song goes back in, in a fresh random order.
  refillFromPlayed(ids: string[], justPlayed: string | null): void {
    const again = this.shuffled(ids.filter(id => this.data.played.includes(id)));
    if (again.length > 1 && again[0] === justPlayed) again.push(again.shift()!); // not the same song twice in a row
    this.data.played = this.data.played.filter(id => !again.includes(id));
    this.data.pool = again;
  }
  reset(ids: string[]): void {
    this.data.history = []; this.data.cursor = -1;
    this.data.played = []; this.data.excluded = []; this.data.reserve = [];
    this.data.pool = this.data.enabled ? this.shuffled(ids) : [...ids];
  }
}
