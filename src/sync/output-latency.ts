interface OutputTiming { state?: string; outputLatency?: number; baseLatency?: number }

// Browser estimates are not acoustic measurements. Native media does not use the probe graph's buffer.
export function browserOutputLatency(context: OutputTiming | null | undefined, routedThroughContext: boolean): number | null {
  try {
    if (context?.state !== 'running') return null;
    const output = context.outputLatency;
    if (typeof output !== 'number' || !Number.isFinite(output) || output <= 0) return null;
    const base = routedThroughContext ? context.baseLatency : 0;
    if (typeof base !== 'number' || !Number.isFinite(base) || base < 0) return null;
    const ms = Math.round((output + base) * 1000);
    return ms > 0 && ms <= 2000 ? ms : null;
  } catch { return null; }
}

export class OutputLatencyEstimator {
  private samples: number[] = [];
  private current: number | null = null;
  reset(): void { this.samples = []; this.current = null; }
  sample(ms: number | null): number | null {
    if (ms === null || !Number.isFinite(ms) || ms <= 0 || ms > 2000) return this.current;
    this.samples.push(ms); this.samples = this.samples.slice(-3);
    const sorted = [...this.samples].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (this.current === null || Math.abs(median - this.current) >= 2) this.current = median;
    return this.current;
  }
}
