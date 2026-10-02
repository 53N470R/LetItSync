/* High-precision audible start gate for desktop Chromium; mobile keeps its media-element path. */
'use strict';

(() => {
  class AudioGate {
    constructor(audio) {
      this.audio = audio;
      this.context = null;
      this.gain = null;
      this.armedFor = null;
    }

    unlock() {
      if (this.context) { this.resume(); return true; }
      const C = window.AudioContext || window.webkitAudioContext;
      // Routing through Web Audio can break lock-screen playback on mobile browsers.
      if (!C || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)) return false;
      try {
        const context = new C({ latencyHint: 'interactive' });
        const source = context.createMediaElementSource(this.audio);
        const gain = context.createGain();
        source.connect(gain).connect(context.destination);
        this.context = context;
        this.gain = gain;
        this.resume();
        return true;
      } catch { return false; }
    }

    arm(key, masterStartMs, serverNowMs) {
      if (!this.context || this.context.state !== 'running' || this.armedFor === key) return false;
      const at = SyncCore.scheduledAudioTime(this.context.currentTime, masterStartMs, serverNowMs);
      const param = this.gain.gain;
      param.cancelScheduledValues(this.context.currentTime);
      param.setValueAtTime(0, this.context.currentTime);
      param.setValueAtTime(0, at);
      param.linearRampToValueAtTime(1, at + 0.025);
      this.armedFor = key;
      return true;
    }

    release() {
      if (!this.context) return;
      const param = this.gain.gain;
      param.cancelScheduledValues(this.context.currentTime);
      param.setValueAtTime(1, this.context.currentTime);
      this.armedFor = null;
    }

    fadeTo(value, seconds) {
      if (!this.context || this.context.state !== 'running') return false;
      const param = this.gain.gain;
      const at = this.context.currentTime;
      param.cancelScheduledValues(at);
      param.setValueAtTime(param.value, at);
      param.linearRampToValueAtTime(value, at + seconds);
      return true;
    }

    resume() { this.context?.resume().catch(() => {}); }
    get state() { return this.context?.state || 'unavailable'; }
  }

  globalThis.SyncAudioGate = AudioGate;
})();
