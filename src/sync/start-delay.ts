import { clamp } from '../../shared/protocol.js';

export class AutoStartDelay {
  delayMs = 0;
  private baseline = 0;
  private advanceMs = 0;
  private elapsed = Infinity;
  private samples: number[] = [];
  begin(): void { this.baseline = this.delayMs; this.advanceMs = 0; this.elapsed = 0; this.samples = []; }
  stop(): void { this.elapsed = Infinity; }
  reset(): void { this.delayMs = 0; this.stop(); }
  sample(driftMs: number, previousRate: number, elapsedSeconds: number): number {
    if (![driftMs, previousRate, elapsedSeconds].every(Number.isFinite) || elapsedSeconds <= 0) return this.delayMs;
    this.elapsed += elapsedSeconds;
    if (this.elapsed > 2 || elapsedSeconds > .5 || Math.abs(driftMs) > 500) { this.stop(); return this.delayMs; }
    // Remove phase recovery already applied by rate control so the learned lag survives convergence.
    this.advanceMs += (previousRate - 1) * elapsedSeconds * 1000;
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
