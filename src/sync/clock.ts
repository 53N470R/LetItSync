import { clamp } from '../../shared/protocol.js';
interface Sample { rtt: number; offset: number; at: number }
export class ServerClock {
  private samples: Sample[] = [];
  private lastUpdate = 0;
  offset = 0;
  rtt = 0;
  ready = false;
  reset(): void { this.samples = []; this.lastUpdate = 0; this.ready = false; }
  record(sent: number, received: number, serverReceived: number, serverSent: number): void {
    const rtt = received - sent - Math.max(0, serverSent - serverReceived);
    const offset = ((serverReceived - sent) + (serverSent - received)) / 2;
    if (![rtt, offset].every(Number.isFinite) || rtt < 0 || rtt > 2000) return;
    this.samples = this.samples.filter(s => received - s.at < 120_000).slice(-39);
    const bestRtt = Math.min(...this.samples.map(s => s.rtt), rtt);
    const cutoff = Math.max(40, bestRtt * 2.5 + 15);
    if (this.samples.length >= 3 && rtt > cutoff) return;
    if (!this.ready) this.samples = this.samples.filter(sample => sample.rtt <= cutoff);
    this.samples.push({ rtt, offset, at: received });
    const best = [...this.samples].sort((a, b) => a.rtt - b.rtt).slice(0, 7);
    const offsets = best.map(s => s.offset).sort((a, b) => a - b);
    const target = offsets[Math.floor(offsets.length / 2)];
    this.rtt = best.reduce((sum, s) => sum + s.rtt, 0) / best.length;
    if (!this.ready) this.offset = target;
    else {
      const limit = Math.max(0, received - this.lastUpdate) * .001;
      this.offset += clamp((target - this.offset) * .15, -limit, limit);
    }
    this.ready = this.samples.length >= 3;
    this.lastUpdate = received;
  }
  now(): number { return performance.now() + this.offset; }
  localTime(serverTime: number): number { return serverTime - this.offset; }
}
