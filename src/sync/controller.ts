import { clamp } from '../../shared/protocol.js';
export type SyncState = 'waiting' | 'downloading' | 'loading' | 'starting' | 'synced' | 'minor correction' | 'major correction' | 'reconnecting' | 'enable audio' | 'audio error';
// Two devices each within 5ms of the authority have at most 10ms estimated separation.
export const SYNC_TARGET_MS = 5;
// Scale the entire recovery response in time, including filtering and braking.
const RECOVERY_SPEED = 1.5;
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
    else this.filteredDrift += (driftSeconds - this.filteredDrift) * (1 - Math.exp(-dt / (.35 / RECOVERY_SPEED)));
    const magnitude = Math.abs(this.filteredDrift);
    if (magnitude > .003) this.correcting = true;
    else if (magnitude < .0015) this.correcting = false;
    // Positive drift means the media position is ahead: slow down. Negative: speed up.
    const limit = RECOVERY_SPEED * (.005 + .010 * clamp((magnitude - .015) / .085, 0, 1));
    const slew = .004 * RECOVERY_SPEED * RECOVERY_SPEED;
    const offset = this.rate - 1;
    // Start easing back before zero: account for phase accumulated while returning to normal speed.
    const stoppingDrift = offset * Math.abs(offset) / (2 * slew);
    const target = this.correcting ? 1 + clamp(-(this.filteredDrift + stoppingDrift) * .7 * RECOVERY_SPEED, -limit, limit) : 1;
    this.rate += clamp(target - this.rate, -slew * dt, slew * dt);
    if (Math.abs(this.rate - 1) < .00005 && !this.correcting) this.rate = 1;
    const withinTarget = Math.abs(driftSeconds) <= SYNC_TARGET_MS / 1000 && magnitude <= SYNC_TARGET_MS / 1000;
    // Never seek, mute or restart to hide drift. Large errors converge gradually and remain visible.
    return { rate: this.rate, hard: false, state: withinTarget ? 'synced' : 'minor correction' };
  }
}
