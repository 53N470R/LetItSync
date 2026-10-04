import { clamp } from '../../shared/protocol.js';
export type SyncState = 'waiting' | 'loading' | 'starting' | 'synced' | 'minor correction' | 'major correction' | 'reconnecting' | 'enable audio';
export class DriftController {
  rate = 1;
  filteredDrift = 0;
  private correcting = false;
  private initialized = false;
  private largeSince = 0;
  private lastHardCorrection = -Infinity;
  reset(): void {
    this.rate = 1; this.filteredDrift = 0; this.correcting = false; this.initialized = false; this.largeSince = 0;
  }
  step(driftSeconds: number, dtSeconds: number, now: number): { rate: number; hard: boolean; state: SyncState } {
    if (!Number.isFinite(driftSeconds)) return { rate: this.rate, hard: false, state: 'waiting' };
    const dt = clamp(dtSeconds, .01, 1);
    if (!this.initialized) { this.filteredDrift = driftSeconds; this.initialized = true; }
    else this.filteredDrift += (driftSeconds - this.filteredDrift) * (1 - Math.exp(-dt / 1.5));
    const magnitude = Math.abs(this.filteredDrift);
    if (magnitude > .02) this.correcting = true;
    else if (magnitude < .008) this.correcting = false;
    // Positive drift means audible audio is ahead: slow down. Negative: speed up.
    const target = this.correcting ? 1 + clamp(-this.filteredDrift * .035, -.005, .005) : 1;
    this.rate += clamp(target - this.rate, -.001 * dt, .001 * dt);
    if (Math.abs(this.rate - 1) < .00005 && !this.correcting) this.rate = 1;
    if (magnitude > 1.5) this.largeSince ||= now;
    else this.largeSince = 0;
    const hard = this.largeSince > 0 && now - this.largeSince > 3000 && now - this.lastHardCorrection > 30_000;
    if (hard) { this.lastHardCorrection = now; this.reset(); }
    return { rate: this.rate, hard, state: hard ? 'major correction' : this.correcting ? 'minor correction' : 'synced' };
  }
}
