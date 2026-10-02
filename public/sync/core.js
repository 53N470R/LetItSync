/* Pure synchronization math shared by the browser controller and deterministic tests. */
'use strict';

(() => {
  const SYNC = Object.freeze({
    intervalMs: 500,
    deadbandSeconds: 0.005,
    lockSeconds: 0.010,
    startupJumpSeconds: 0.12,
    emergencySeconds: 0.5,
    emergencyCooldownMs: 15000,
    // Gain-scheduled PI loop: gentle near lock, faster for clearly audible phase error.
    proportionalGainNear: 0.06,
    proportionalGainNormal: 0.12,
    proportionalGainRecovery: 0.18,
    integralGain: 0.008,
    integralLimit: 0.18,
    maxRateDelta: 0.012,
    maxRateSlewPerSecond: 0.003,
  });

  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const half = Math.floor(sorted.length / 2);
    if (!sorted.length) return 0;
    return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
  };

  function outputLeadMs(context) {
    const output = context?.outputLatency;
    if (!Number.isFinite(output) || output < 0 || output > 1.5) return null;
    // outputLatency is the delay from the media timeline to the audible device.
    // baseLatency describes an AudioContext graph, which this direct media element does not use.
    return Math.round(output * 1000);
  }

  function shouldHardResync(errorSeconds, { startup = false, buffered = 0 } = {}) {
    return Number.isFinite(errorSeconds) && startup && buffered > 1.5 &&
      Math.abs(errorSeconds) > SYNC.startupJumpSeconds;
  }

  function timelinePosition(playback, serverNowMs, outputOffsetMs = 0) {
    if (!playback?.playing) return Math.max(0, playback?.pos || 0);
    return (serverNowMs - playback.startedAt + outputOffsetMs) / 1000;
  }

  function acceptPlaybackUpdate(current, incoming, currentQid, incomingQid) {
    return (incoming?.generation ?? 0) >= (current?.generation ?? 0);
  }

  function scheduledAudioTime(audioNowSeconds, masterStartMs, serverNowMs) {
    return audioNowSeconds + Math.max(0, (masterStartMs - serverNowMs) / 1000);
  }

  const TRANSITIONS = Object.freeze({
    IDLE: ['LOADING', 'BUFFERING', 'READY', 'WAITING_FOR_START', 'ACQUIRING_LOCK'],
    LOADING: ['BUFFERING', 'READY', 'WAITING_FOR_START'],
    BUFFERING: ['READY', 'WAITING_FOR_START', 'ACQUIRING_LOCK', 'SUSPENDED'],
    READY: ['BUFFERING', 'WAITING_FOR_START', 'ACQUIRING_LOCK', 'SUSPENDED'],
    WAITING_FOR_START: ['BUFFERING', 'ACQUIRING_LOCK', 'SUSPENDED'],
    ACQUIRING_LOCK: ['LOCKED', 'RECOVERING', 'BUFFERING', 'WAITING_FOR_START', 'SUSPENDED'],
    LOCKED: ['RECOVERING', 'BUFFERING', 'SUSPENDED', 'ACQUIRING_LOCK'],
    RECOVERING: ['ACQUIRING_LOCK', 'LOCKED', 'BUFFERING', 'SUSPENDED'],
    SUSPENDED: ['BUFFERING', 'READY', 'WAITING_FOR_START', 'ACQUIRING_LOCK', 'RECOVERING'],
    ERROR: ['LOADING', 'BUFFERING'],
  });

  class SyncStateMachine {
    constructor() { this.state = 'IDLE'; }
    transition(next) {
      if (next === this.state) return true;
      if (next === 'IDLE' || next === 'LOADING' || next === 'BUFFERING' ||
          next === 'READY' || next === 'ERROR' || TRANSITIONS[this.state]?.includes(next)) {
        this.state = next;
        return true;
      }
      return false;
    }
  }

  class ClockEstimator {
    constructor() { this.reset(); }

    reset() {
      this.samples = [];
      this.offset = 0;
      this.rtt = null;
      this.ready = false;
      this.lastSampleAt = 0;
      this.lastWallAt = 0;
      this.previousUpdateAt = 0;
      this.rawOffset = null;
    }

    sample(t0, serverReceive, serverSend, t3, wallNow = Date.now()) {
      const processing = serverSend - serverReceive;
      const rtt = (t3 - t0) - processing;
      if (![t0, serverReceive, serverSend, t3, rtt].every(Number.isFinite) || rtt < 0 || rtt > 3000) return false;
      if ((this.lastSampleAt && t3 - this.lastSampleAt > 15000) ||
          (this.lastWallAt && wallNow - this.lastWallAt > 15000)) this.reset();
      this.lastSampleAt = t3;
      this.lastWallAt = wallNow;

      const offset = ((serverReceive - t0) + (serverSend - t3)) / 2;
      this.samples.push({ rtt, offset, at: t3 });
      this.samples = this.samples.filter((sample) => t3 - sample.at <= 120000).slice(-80);

      const ordered = [...this.samples].sort((a, b) => a.rtt - b.rtt);
      const floor = ordered[0].rtt;
      const trusted = ordered.filter((sample) => sample.rtt <= floor + Math.max(15, floor * 0.5));
      const best = trusted.slice(0, Math.max(3, Math.ceil(trusted.length * 0.4)));
      this.rawOffset = median(best.map((sample) => sample.offset));
      this.rtt = median(best.map((sample) => sample.rtt));

      if (!this.ready && this.samples.length >= 4) {
        this.offset = this.rawOffset;
        this.ready = true;
      } else if (this.ready) {
        const elapsed = Math.max(0.1, Math.min(5, (t3 - (this.previousUpdateAt || t3 - 2000)) / 1000));
        this.offset += clamp((this.rawOffset - this.offset) * 0.1, -elapsed, elapsed);
      }
      this.previousUpdateAt = t3;
      return true;
    }

    now(localMs) { return localMs + this.offset; }
    precision() { return this.rtt == null ? null : this.rtt / 2; }
  }

  class PhaseController {
    constructor() {
      this.lastEmergencyAt = -Infinity;
      this.reset();
    }

    reset(atMs = null) {
      this.history = [];
      this.filtered = null;
      this.raw = null;
      this.noise = 0;
      this.integral = 0;
      this.rate = 1;
      this.commanded = 1;
      this.lastAt = null;
      this.outlierSign = 0;
      this.outlierCount = 0;
      this.lockCount = 0;
      this.state = 'ACQUIRING_LOCK';
      this.confidence = 0;
      if (atMs != null) this.lastEmergencyAt = atMs;
    }

    update(rawSeconds, atMs, { startup = false, buffered = 0 } = {}) {
      if (!Number.isFinite(rawSeconds) || !Number.isFinite(atMs)) return this.snapshot(false);
      const elapsed = this.lastAt == null ? SYNC.intervalMs / 1000
        : clamp((atMs - this.lastAt) / 1000, 0.05, 2);
      this.lastAt = atMs;
      this.raw = rawSeconds;

      if (this.filtered != null && Math.abs(rawSeconds - this.filtered) > 0.25 && this.history.length >= 3) {
        const sign = Math.sign(rawSeconds - this.filtered);
        this.outlierCount = sign === this.outlierSign ? this.outlierCount + 1 : 1;
        this.outlierSign = sign;
        if (this.outlierCount < 3) {
          this.confidence = Math.max(0, this.confidence - 0.1);
          return this.snapshot(false);
        }
        this.history = [];
        this.filtered = rawSeconds;
      }
      this.outlierCount = 0;

      this.history.push(rawSeconds);
      if (this.history.length > 9) this.history.shift();
      const center = median(this.history.slice(-5));
      this.noise = median(this.history.slice(-7).map((value) => Math.abs(value - center)));
      this.filtered = this.filtered == null ? center
        : this.filtered + clamp(elapsed * 0.7, 0.1, 0.35) * (center - this.filtered);

      const tolerance = Math.max(SYNC.deadbandSeconds, Math.min(0.03, this.noise * 2.5));
      const error = Math.abs(this.filtered) <= tolerance
        ? 0 : this.filtered - Math.sign(this.filtered) * tolerance;
      if (error) this.integral = clamp(this.integral + error * elapsed,
        -SYNC.integralLimit, SYNC.integralLimit);
      else this.integral *= Math.max(0, 1 - elapsed * 0.2);

      const magnitude = Math.abs(error);
      // Continuous gain scheduling avoids target-rate steps at the error thresholds.
      const proportionalGain = magnitude < 0.02 ? SYNC.proportionalGainNear
        : magnitude < 0.06 ? SYNC.proportionalGainNear + (magnitude - 0.02) / 0.04 *
          (SYNC.proportionalGainNormal - SYNC.proportionalGainNear)
        : SYNC.proportionalGainNormal + Math.min(1, (magnitude - 0.06) / 0.06) *
          (SYNC.proportionalGainRecovery - SYNC.proportionalGainNormal);
      const correction = clamp(-proportionalGain * error - SYNC.integralGain * this.integral,
        -SYNC.maxRateDelta, SYNC.maxRateDelta);
      this.commanded = 1 + correction;
      this.rate += clamp(this.commanded - this.rate,
        -SYNC.maxRateSlewPerSecond * elapsed, SYNC.maxRateSlewPerSecond * elapsed);
      this.rate = clamp(this.rate, 1 - SYNC.maxRateDelta, 1 + SYNC.maxRateDelta);

      if (Math.abs(this.filtered) < SYNC.lockSeconds && this.noise < 0.01) this.lockCount++;
      else this.lockCount = 0;
      this.state = this.lockCount >= 6 ? 'LOCKED'
        : Math.abs(this.filtered) > 0.1 ? 'RECOVERING' : 'ACQUIRING_LOCK';
      this.confidence = clamp(this.history.length / 9 * (1 - Math.min(1, this.noise / 0.04)), 0, 1);

      const enoughBuffer = buffered > 1.5;
      const startupRecovery = this.history.length >= 2 &&
        shouldHardResync(this.filtered, { startup, buffered });
      const emergencyRecovery = !startup && enoughBuffer && this.history.length >= 4 &&
        Math.abs(this.filtered) > SYNC.emergencySeconds &&
        this.history.slice(-4).every((value) => Math.abs(value) > SYNC.emergencySeconds &&
          Math.sign(value) === Math.sign(this.filtered));
      const hardResync = (startupRecovery || emergencyRecovery) &&
        atMs - this.lastEmergencyAt >= SYNC.emergencyCooldownMs;
      if (hardResync) this.lastEmergencyAt = atMs;
      return this.snapshot(hardResync);
    }

    snapshot(hardResync) {
      return {
        raw: this.raw,
        filtered: this.filtered,
        noise: this.noise,
        rate: this.rate,
        commanded: this.commanded,
        state: this.state,
        confidence: this.confidence,
        hardResync,
      };
    }
  }

  globalThis.SyncCore = Object.freeze({
    SYNC,
    ClockEstimator,
    PhaseController,
    SyncStateMachine,
    acceptPlaybackUpdate,
    outputLeadMs,
    shouldHardResync,
    scheduledAudioTime,
    timelinePosition,
  });
})();
