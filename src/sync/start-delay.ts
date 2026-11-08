import { clamp } from '../../shared/protocol.js';

export class AutoStartDelay {
  delayMs = 0;
  private baseline = 0;
  private advanceMs = 0;
  private active = false;
  private needsRebase = false;
  private samples: number[] = [];
  begin(): void { this.baseline = this.delayMs; this.advanceMs = 0; this.active = true; this.needsRebase = false; this.samples = []; }
  stop(): void { this.active = false; }
  calibrate(deltaMs: number): void {
    if (!this.active || !Number.isFinite(deltaMs)) return;
    this.baseline -= deltaMs;
  }
  reset(): void { this.delayMs = 0; this.stop(); }
  sample(driftMs: number, previousRate: number, elapsedSeconds: number): number {
    if (!this.active || ![driftMs, previousRate, elapsedSeconds].every(Number.isFinite) || elapsedSeconds <= 0) return this.delayMs;
    // Remove phase recovery already applied by rate control so the learned lag survives convergence.
    this.advanceMs += (previousRate - 1) * elapsedSeconds * 1000;
    // Skip stale/noisy measurements without disabling compensation for the rest of the song.
    if (elapsedSeconds > .5 || Math.abs(driftMs) > 500) { this.samples = []; this.needsRebase = true; return this.delayMs; }
    if (this.needsRebase) {
      this.baseline = this.delayMs + driftMs - this.advanceMs; this.needsRebase = false;
    }
    this.samples.push(clamp(this.baseline - driftMs + this.advanceMs, 0, 500));
    this.samples = this.samples.slice(-5);
    if (this.samples.length >= 3) {
      const sorted = [...this.samples].sort((a, b) => a - b);
      const target = Math.round(sorted[Math.floor(sorted.length / 2)]);
      if (Math.abs(target - this.delayMs) >= 2) this.delayMs = target;
    }
    return this.delayMs;
  }
}
