import { clamp } from '../../shared/protocol.js';
export type SyncState = 'waiting' | 'loading' | 'starting' | 'synced' | 'minor correction' | 'major correction' | 'reconnecting' | 'enable audio';
// Two devices each within 5ms of the authority have at most 10ms estimated separation.
export const SYNC_TARGET_MS = 5;
export class DriftController {
  rate = 1;
  filteredDrift = 0;
  private correcting = false;
  private initialized = false;
  reset(): void {
    this.rate = 1; this.filteredDrift = 0; this.correcting = false; this.initialized = false;
  }
  step(driftSeconds: number, dtSeconds: number, _now: number): { rate: number; hard: boolean; state: SyncState } {
    if (!Number.isFinite(driftSeconds)) return { rate: this.rate, hard: false, state: 'waiting' };
    const dt = clamp(dtSeconds, .01, 1);
    if (!this.initialized) { this.filteredDrift = driftSeconds; this.initialized = true; }
    else this.filteredDrift += (driftSeconds - this.filteredDrift) * (1 - Math.exp(-dt / .35));
    const magnitude = Math.abs(this.filteredDrift);
    if (magnitude > .003) this.correcting = true;
    else if (magnitude < .0015) this.correcting = false;
    // Positive drift means audible audio is ahead: slow down. Negative: speed up.
    const target = this.correcting ? 1 + clamp(-this.filteredDrift * .12, -.005, .005) : 1;
    this.rate += clamp(target - this.rate, -.002 * dt, .002 * dt);
    if (Math.abs(this.rate - 1) < .00005 && !this.correcting) this.rate = 1;
    const withinTarget = Math.abs(driftSeconds) <= SYNC_TARGET_MS / 1000 && magnitude <= SYNC_TARGET_MS / 1000;
    // Never seek, mute or restart to hide drift. Large errors converge gradually and remain visible.
    return { rate: this.rate, hard: false, state: withinTarget ? 'synced' : 'minor correction' };
  }
}
