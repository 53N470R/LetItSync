import type { RoomSnapshot, Track } from '../../shared/protocol.js';
import { audiblePosition, clamp, pipelineStart, roomPosition } from '../../shared/protocol.js';
import { DriftController, type SyncState } from './controller.js';
import { TrackLoader } from './loader.js';
import { RoomConnection } from './network.js';
import { acquireArtwork } from '../private-artwork.js';
import { readPreference, writePreference } from '../preferences.js';
import { browserOutputLatency, OutputLatencyEstimator } from './output-latency.js';
import { AutoStartDelay } from './start-delay.js';

export interface Diagnostics {
  state: SyncState; driftMs: number | null; rate: number; ready: boolean;
  position: number; rtt: number; offset: number; latencyMs: number; version: number;
  latencySource: 'automatic' | 'manual' | 'unavailable';
  autoDelayMs: number;
}
export class PlaybackEngine {
  private activeAudio = new Audio();
  get audio(): HTMLAudioElement { return this.activeAudio; }
  private standbyAudio: HTMLAudioElement | null = null;
  private retiringAudio: HTMLAudioElement | null = null;
  private unlocking: Promise<void> | null = null;
  private readonly nativeMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  readonly loader: TrackLoader;
  private controller = new DriftController();
  private startDelay = new AutoStartDelay();
  private context: AudioContext | null = null;
  private latencyProbe: AudioContext | null = null;
  private autoLatency = true;
  private latencyEstimator = new OutputLatencyEstimator();
  private gain: GainNode | null = null;
  private room: RoomSnapshot | null = null;
  private signature = '';
  private operation = 0;
  private abort: AbortController | null = null;
  private scheduled: ReturnType<typeof setTimeout> | null = null;
  private pendingStart: { at: number; action: () => void } | null = null;
  private fadeTimer: ReturnType<typeof setTimeout> | null = null;
  private finishFade: (() => void) | null = null;
  private preloadedId: string | null = null;
  private silentUrl: string | null = null;
  private controlTimer: ReturnType<typeof setInterval>;
  private lastControl = performance.now();
  private lastMediaUpdate = 0;
  private volume = readPreference('letitsync-volume', .8);
  private fadeLevel = 1;
  private fadeTarget = 1;
  private disposed = false;
  private artworkRelease: (() => void) | null = null;
  private waitingForClock = false;
  enabled = false;
  latencyMs = 0;
  metrics: Diagnostics = { state: 'waiting', driftMs: null, rate: 1, ready: false, position: 0, rtt: 0, offset: 0, latencyMs: 0, version: 0, latencySource: 'unavailable', autoDelayMs: 0 };
  onChange: (metrics: Diagnostics) => void = () => {};
  onError: (message: string) => void = () => {};
  constructor(readonly connection: RoomConnection) {
    this.loader = new TrackLoader(connection.session);
    this.volume = Number.isFinite(this.volume) ? clamp(this.volume, 0, 1) : .8;
    this.audio.preload = 'auto';
    // Pitch-preserving stretchers can bypass tiny rate changes, leaving drift stuck.
    // Continuous resampling applies the bounded correction without switching stretch modes.
    this.audio.preservesPitch = false;
    this.audio.setAttribute('playsinline', ''); this.updateVolume();
    this.bindAudio(this.audio, true);
    this.controlTimer = setInterval(() => this.control(), 100);
    document.addEventListener('visibilitychange', this.visibility);
    window.addEventListener('pageshow', this.pageShow);
    window.addEventListener('online', this.pageShow);
    navigator.mediaDevices?.addEventListener('devicechange', this.outputChanged);
    connection.onClock = () => {
      if (connection.clock.ready && this.waitingForClock && this.room) {
        this.waitingForClock = false; void this.apply(this.room, true);
      }
      this.control();
    };
    this.installMediaSession();
  }
  private bindAudio(audio: HTMLAudioElement, bind: boolean): void {
    const method = bind ? 'addEventListener' : 'removeEventListener';
    audio[method]('error', this.audioError); audio[method]('waiting', this.buffering);
    audio[method]('playing', this.playing); audio[method]('timeupdate', this.timeUpdate);
    audio[method]('ended', this.ended);
  }
  private beginNativeHandoff(): void {
    if (!this.nativeMobile || !this.standbyAudio || this.retiringAudio || (this.audio.paused && !this.audio.ended)) return;
    // The old stream keeps Android's media session active while the prepared one waits for its deadline.
    this.retiringAudio = this.audio; this.bindAudio(this.retiringAudio, false);
    this.activeAudio = this.standbyAudio; this.standbyAudio = null;
    this.bindAudio(this.audio, true); this.updateVolume();
  }
  private finishNativeHandoff(): void {
    if (!this.retiringAudio) return;
    this.retiringAudio.pause(); this.retiringAudio.playbackRate = 1;
    this.standbyAudio = this.retiringAudio; this.retiringAudio = null;
  }
  private audioError = () => {
    if (!this.disposed) { this.setState('waiting'); this.onError('Your browser could not play this audio format. Try MP3, AAC/M4A or WAV.'); }
  };
  private buffering = () => { if (this.enabled) { this.metrics.ready = false; this.metrics.driftMs = null; this.setState('loading'); } };
  private playing = () => {
    this.metrics.ready = this.loader.currentId !== null && this.loader.currentId === this.room?.timeline.trackId;
    this.finishNativeHandoff();
  };
  private timeUpdate = () => { this.control(); };
  private ended = () => {
    if (this.disposed) return;
    // Ask the authority for its next state; clients must not independently skip the room queue.
    if (this.enabled && this.room?.timeline.status === 'playing') {
      this.metrics.ready = false; this.metrics.driftMs = null; this.setState('loading');
      this.connection.recover();
    }
    this.control();
  };
  private visibility = () => {
    if (document.hidden) {
      // Finish an in-flight fade before Chrome can suspend its chained timers.
      if (this.finishFade) {
        if (this.fadeTimer) clearTimeout(this.fadeTimer); this.fadeTimer = null;
        this.fadeLevel = this.fadeTarget;
        if (this.gain && this.context) this.gain.gain.cancelScheduledValues(this.context.currentTime);
        this.updateVolume(); this.finishFade(); this.finishFade = null;
      }
    }
    else { this.lastControl = performance.now(); this.recover(); }
  };
  private pageShow = () => { this.recover(); };
  private outputChanged = () => {
    if (!this.autoLatency || this.disposed) return;
    this.startDelay.reset(); this.metrics.autoDelayMs = 0;
    if (!this.audio.paused && this.room?.timeline.status === 'playing') this.startDelay.begin();
    this.latencyEstimator.reset(); this.metrics.latencySource = 'unavailable';
    this.ensureLatencyProbe(); this.sampleOutputLatency();
  };
  private recover(): void {
    if (this.audio.paused && this.room?.timeline.status === 'playing') this.signature = '';
    if (this.context?.state === 'suspended') void this.context.resume().catch(() => {});
    this.connection.recover(true);
  }
  private setState(state: SyncState): void { this.metrics.state = state; }
  private stopImmediately(): void {
    this.operation++; this.abort?.abort(); this.cancelSchedule();
    if (this.fadeTimer) clearTimeout(this.fadeTimer);
    this.fadeTimer = null; this.finishFade?.(); this.finishFade = null;
    this.waitingForClock = false;
    this.audio.pause(); this.finishNativeHandoff(); this.audio.playbackRate = 1;
    this.controller.reset(); this.startDelay.stop(); this.metrics.driftMs = null; this.metrics.rate = 1;
    this.setState('waiting');
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  }
  pause(): void {
    if (!this.connection.connected) { this.connection.action('pause'); return; }
    this.stopImmediately(); this.signature = '';
    this.connection.action('pause');
  }
  setConnected(connected: boolean): void {
    if (!connected) { this.setState('reconnecting'); this.audio.playbackRate = 1; this.controller.reset(); }
    else if (this.audio.paused && this.room?.timeline.status === 'playing') this.signature = '';
  }
  private updateVolume(): void {
    this.audio.muted = this.volume === 0;
    if (this.gain) { this.audio.volume = this.volume; this.gain.gain.value = this.fadeLevel; }
    else this.audio.volume = this.volume * this.fadeLevel;
    if (this.retiringAudio) { this.retiringAudio.muted = this.volume === 0; this.retiringAudio.volume = this.volume; }
  }
  setVolume(volume: number): void {
    this.volume = clamp(volume, 0, 1); this.updateVolume(); writePreference('letitsync-volume', String(this.volume));
  }
  setLatency(latencyMs: number): void {
    this.autoLatency = false; this.metrics.latencySource = 'manual';
    this.applyLatency(latencyMs);
  }
  setAutomaticLatency(fallbackMs = 0): void {
    this.autoLatency = true; this.latencyEstimator.reset(); this.metrics.latencySource = 'unavailable';
    this.applyLatency(fallbackMs);
    if (this.enabled) { this.ensureLatencyProbe(); this.sampleOutputLatency(); }
  }
  private applyLatency(latencyMs: number): void {
    latencyMs = Number.isFinite(latencyMs) ? clamp(latencyMs, 0, 2000) : 0;
    if (latencyMs === this.latencyMs) return;
    this.startDelay.calibrate(latencyMs - this.latencyMs);
    this.latencyMs = clamp(latencyMs, 0, 2000); this.metrics.latencyMs = this.latencyMs;
    // Keep the running rate correction. A new output estimate must not restart convergence.
    this.connection.device(this.enabled, this.latencyMs, !this.autoLatency);
  }
  private ensureLatencyProbe(): void {
    if (!this.autoLatency || this.disposed || typeof AudioContext === 'undefined') return;
    try {
      // On phones, inspect the default output without routing native playback through Web Audio.
      this.latencyProbe ??= this.context ?? new AudioContext({ latencyHint: 'playback' });
      if (this.latencyProbe.state === 'suspended') void this.latencyProbe.resume().then(() => {
        if (!this.disposed) this.sampleOutputLatency();
      }).catch(() => {});
    } catch { /* Unsupported timing keeps the manual fallback available. */ }
  }
  private sampleOutputLatency(): void {
    if (!this.autoLatency || this.disposed) return;
    const estimate = this.latencyEstimator.sample(browserOutputLatency(this.latencyProbe, this.latencyProbe === this.context && Boolean(this.gain)));
    if (estimate !== null) { this.metrics.latencySource = 'automatic'; this.applyLatency(estimate); }
  }
  // Unlock both native players from the same tap; a later locked-screen handoff must not need another gesture.
  unlock(): Promise<void> {
    if (this.enabled) return Promise.resolve();
    this.unlocking ??= this.unlockAudio().finally(() => { this.unlocking = null; });
    return this.unlocking;
  }
  private async unlockAudio(): Promise<void> {
    if (this.enabled) return;
    if (!this.audio.src) {
      const wav = new ArrayBuffer(44 + 1600); const view = new DataView(wav);
      const text = (at: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i)); };
      text(0, 'RIFF'); view.setUint32(4, 1636, true); text(8, 'WAVE'); text(12, 'fmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
      text(36, 'data'); view.setUint32(40, 1600, true);
      this.silentUrl = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' })); this.audio.src = this.silentUrl;
    }
    this.audio.muted = true;
    const play = this.audio.play();
    let standbyPlay: Promise<void> | null = null;
    if (/Android/i.test(navigator.userAgent)) {
      this.standbyAudio ??= new Audio();
      this.standbyAudio.preload = 'auto'; this.standbyAudio.preservesPitch = false;
      this.standbyAudio.setAttribute('playsinline', ''); this.standbyAudio.muted = true;
      this.standbyAudio.src = this.silentUrl || this.audio.src;
      standbyPlay = this.standbyAudio.play();
    }
    // A gain graph gives desktop fades precise audio-clock ramps. Native phone audio avoids background graph suspension.
    if (!this.nativeMobile) {
      try {
        if (!this.context) {
          this.context = new AudioContext({ latencyHint: 'playback' });
          this.gain = this.context.createGain();
          this.context.createMediaElementSource(this.audio).connect(this.gain); this.gain.connect(this.context.destination);
        }
        void this.context.resume().catch(() => {});
      } catch { /* Native audio is still available. */ }
    }
    this.ensureLatencyProbe();
    try { await Promise.all([play, standbyPlay]); }
    catch { this.audio.pause(); this.standbyAudio?.pause(); this.audio.muted = false; this.setState('enable audio'); throw new Error('Tap Enable audio to allow music playback on this device.'); }
    this.standbyAudio?.pause();
    this.audio.pause(); this.audio.muted = false; this.enabled = true; this.updateVolume();
    this.sampleOutputLatency();
    this.connection.device(true, this.latencyMs);
    if (this.room) await this.apply(this.room, true);
  }
  private cancelSchedule(): void {
    if (this.scheduled) clearTimeout(this.scheduled);
    this.scheduled = null; this.pendingStart = null;
  }
  private runScheduled(): boolean {
    const pending = this.pendingStart;
    if (!pending || this.disposed || !this.connection.clock.ready || this.connection.clock.localTime(pending.at) - performance.now() > 1) return false;
    this.cancelSchedule(); pending.action(); return true;
  }
  private schedule(serverTime: number, action: () => void): void {
    this.cancelSchedule();
    const pending = { at: serverTime, action }; this.pendingStart = pending;
    const tick = () => {
      if (this.pendingStart !== pending || this.runScheduled()) return;
      if (!this.connection.clock.ready) { this.scheduled = setTimeout(tick, 50); return; }
      const remaining = this.connection.clock.localTime(serverTime) - performance.now();
      this.scheduled = setTimeout(tick, remaining > 50 ? remaining - 25 : Math.min(remaining, 5));
    };
    tick();
  }
  private waitPlayable(signal: AbortSignal): Promise<void> {
    if (this.audio.readyState >= 3 && !this.audio.seeking) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Audio preparation timed out. Try another format or reconnect.')), 20_000);
      const canplay = () => { if (this.audio.readyState >= 3 && !this.audio.seeking) finish(); };
      const failed = () => finish(new Error('This audio format is not supported by your browser.'));
      const aborted = () => finish(new DOMException('Cancelled', 'AbortError'));
      const finish = (err?: Error) => {
        clearTimeout(timer); this.audio.removeEventListener('canplay', canplay); this.audio.removeEventListener('error', failed);
        this.audio.removeEventListener('seeked', canplay);
        signal.removeEventListener('abort', aborted); err ? reject(err) : resolve();
      };
      this.audio.addEventListener('canplay', canplay); this.audio.addEventListener('error', failed);
      this.audio.addEventListener('seeked', canplay);
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) aborted();
    });
  }
  private metadata(track: Track): void {
    if (!('mediaSession' in navigator)) return;
    const metadata = { title: track.title, artist: track.artist, album: track.album || 'LetItSync' };
    navigator.mediaSession.metadata = new MediaMetadata({ ...metadata, artwork: [{ src: `${location.origin}/icon.svg`, sizes: '512x512', type: 'image/svg+xml' }] });
    this.artworkRelease?.(); this.artworkRelease = null;
    if (track.artwork) {
    try {
    const image = acquireArtwork(track.artwork, this.connection.session); this.artworkRelease = image.release;
    void image.url.then(url => {
      if (!this.disposed && this.loader.currentId === track.id) navigator.mediaSession.metadata = new MediaMetadata({ ...metadata, artwork: [{ src: url }] });
    }).catch(() => {});
    } catch { /* Invalid or unavailable artwork never blocks playback. */ }
    }
  }
  private preloadNext(room: RoomSnapshot): void {
    const next = room.tracks.find(track => track.id === room.nextTrackId);
    if (this.enabled && this.metrics.ready && this.loader.currentId === room.timeline.trackId && next && next.id !== room.timeline.trackId && next.id !== this.preloadedId) {
      this.preloadedId = next.id;
      void this.loader.preload(next).catch(() => { if (this.preloadedId === next.id) this.preloadedId = null; });
    }
  }
  async apply(room: RoomSnapshot, force = false): Promise<void> {
    this.room = room;
    const t = room.timeline;
    this.metrics.version = t.version;
    if (t.status === 'playing' || t.status === 'preparing') this.preloadNext(room);
    const key = `${t.version}:${t.status}:${t.anchorTime}:${t.pauseAt}`;
    if (key === this.signature && !force) return;
    if (t.status === 'paused' || t.status === 'idle') {
      this.stopImmediately(); this.signature = key;
      this.metrics.position = t.position;
      return;
    }
    if (!this.connection.clock.ready) { this.waitingForClock = true; this.setState('waiting'); return; }
    if (t.status === 'playing' && t.pauseAt !== null && this.loader.currentId === t.trackId && !this.audio.paused) {
      this.signature = key;
      this.schedule(pipelineStart(t.pauseAt, this.latencyMs), () => { this.audio.pause(); this.audio.playbackRate = 1; this.setState('waiting'); });
      return;
    }
    if (force && key === this.signature && t.status === 'playing' && !this.audio.paused) return;
    this.signature = key; const operation = ++this.operation;
    this.metrics.driftMs = null;
    this.cancelSchedule(); this.abort?.abort(); this.abort = new AbortController();
    const track = room.tracks.find(track => track.id === t.trackId);
    if (!track) { this.audio.pause(); this.finishNativeHandoff(); this.metrics.ready = false; this.setState('waiting'); return; }
    if (!this.enabled) { this.setState('enable audio'); return; }
    try {
      if (this.loader.currentId !== track.id || this.audio.readyState < 3) {
        this.setState('loading'); this.metrics.ready = false;
        // Retain native playback/notification ownership while downloading the next track.
        const url = await this.loader.load(track);
        if (operation !== this.operation || this.disposed) return;
        this.beginNativeHandoff();
        if (!this.retiringAudio) await this.fade(0, 35);
        if (operation !== this.operation || this.disposed) return;
        this.audio.pause();
        this.loader.currentId = track.id; this.audio.src = url; this.audio.load();
        await this.waitPlayable(this.abort.signal);
        if (operation !== this.operation || this.disposed) return;
        this.metadata(track);
      }
      this.metrics.ready = true;
      if (t.status === 'preparing') {
        if (!this.retiringAudio) await this.fade(0, 35);
        if (operation !== this.operation) return;
        this.audio.pause(); this.audio.playbackRate = 1; this.audio.currentTime = t.position;
        await this.waitPlayable(this.abort.signal);
        if (operation !== this.operation || this.disposed) return;
        this.controller.reset(); this.startDelay.stop(); this.setState('waiting');
        this.connection.send({ type: 'ready', version: t.version, trackId: track.id, rttMs: this.connection.clock.rtt });
      } else {
        // A readiness commit or shared seek gets one pipeline target; late joiners catch up from the authoritative clock.
        if (!this.retiringAudio) await this.fade(0, 35);
        if (operation !== this.operation) return;
        this.audio.pause(); this.audio.playbackRate = 1; this.controller.reset();
        this.setState('starting');
        const startLeadMs = this.startDelay.nextStartMs();
        const pipelineTime = pipelineStart(t.anchorTime, Math.min(2000, this.latencyMs + startLeadMs));
        let feedTime = pipelineTime;
        const positionAt = (time: number) => clamp(t.position + Math.max(0, time - pipelineTime) / 1000,
          0, Math.max(0, track.duration - .01));
        // A late device must prepare a future position; seeking to "now" starts it one seek behind.
        if (Math.abs(this.audio.currentTime - positionAt(this.connection.clock.now())) > .001) {
          let preparationMs = 150;
          for (let attempt = 0; attempt < 3; attempt++) {
            const before = this.connection.clock.now();
            feedTime = Math.max(pipelineTime, before + preparationMs);
            this.audio.currentTime = positionAt(feedTime);
            await this.waitPlayable(this.abort.signal);
            if (operation !== this.operation || this.disposed) return;
            const after = this.connection.clock.now();
            if (after <= feedTime - 10) break;
            preparationMs = Math.max(150, after - before + 100);
          }
        }
        // Prepared devices keep the shared deadline. All catch-up seeks finish while paused.
        this.schedule(feedTime, () => {
          if (operation !== this.operation || this.disposed) return;
          this.startDelay.begin(startLeadMs); this.lastControl = performance.now();
          this.fadeLevel = 1; this.updateVolume();
          void this.audio.play().then(() => {
            if (operation !== this.operation) return;
            this.finishNativeHandoff();
            this.setState('starting');
            if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
            if (t.pauseAt !== null) this.schedule(pipelineStart(t.pauseAt, this.latencyMs), () => this.audio.pause());
          }).catch(() => {
            if (operation !== this.operation || this.disposed) return;
            this.finishNativeHandoff();
            this.enabled = false; this.connection.device(false, this.latencyMs); this.setState('enable audio');
            this.onError('Tap Enable audio to resume on this device.');
          });
        });
      }
      this.preloadNext(room);
    } catch (e) {
      if (operation !== this.operation || this.disposed || (e as Error).name === 'AbortError') return;
      this.finishNativeHandoff();
      this.signature = ''; this.setState('waiting'); this.onError((e as Error).message);
    }
  }
  private fade(target: number, milliseconds: number): Promise<void> {
    if (this.fadeTimer) clearTimeout(this.fadeTimer);
    this.finishFade?.(); this.finishFade = null;
    this.fadeTimer = null; this.fadeTarget = target;
    // A hidden page must not wait for animation callbacks to prepare the next song.
    if (document.hidden) {
      this.fadeLevel = target;
      if (this.gain && this.context) this.gain.gain.cancelScheduledValues(this.context.currentTime);
      this.updateVolume();
      return Promise.resolve();
    }
    const from = this.fadeLevel; const started = performance.now();
    if (this.gain && this.context?.state === 'running') {
      this.gain.gain.cancelScheduledValues(this.context.currentTime);
      this.gain.gain.setValueAtTime(from, this.context.currentTime);
      this.gain.gain.linearRampToValueAtTime(target, this.context.currentTime + milliseconds / 1000);
    }
    return new Promise(resolve => {
      this.finishFade = resolve;
      const tick = () => {
        const fraction = Math.min(1, (performance.now() - started) / milliseconds);
        this.fadeLevel = from + (target - from) * fraction;
        if (!this.gain) this.audio.volume = this.volume * this.fadeLevel;
        if (fraction < 1) this.fadeTimer = setTimeout(tick, 8);
        else { this.fadeTimer = null; this.finishFade = null; resolve(); }
      };
      tick();
    });
  }
  private control(): void {
    this.runScheduled();
    const at = performance.now();
    // Fresh network samples also drive correction when mobile intervals are delayed.
    if (this.disposed || at - this.lastControl < 90) return;
    const elapsed = (at - this.lastControl) / 1000; this.lastControl = at;
    if (this.enabled) this.sampleOutputLatency();
    const t = this.room?.timeline;
    this.metrics.rtt = this.connection.clock.rtt; this.metrics.offset = this.connection.clock.offset;
    this.metrics.rate = this.audio.playbackRate;
    if (t) {
      const duration = this.room?.tracks.find(track => track.id === t.trackId)?.duration;
      const expected = roomPosition(t, this.connection.clock.now(), duration);
      const sourceMatches = this.loader.currentId === t.trackId;
      this.metrics.position = this.enabled && t.status === 'playing'
        ? sourceMatches && (!this.audio.paused || this.audio.ended)
          ? clamp(audiblePosition(this.audio.currentTime, this.latencyMs, this.audio.playbackRate), 0, duration ?? Infinity)
          : t.position
        : expected;
      if (this.enabled && this.connection.connected && this.connection.clock.ready && t.status === 'playing' && t.pauseAt === null &&
          sourceMatches && this.metrics.ready && !this.audio.paused && !this.audio.seeking && this.audio.readyState >= 3 && this.connection.clock.now() > t.anchorTime + 100) {
        const drift = audiblePosition(this.audio.currentTime, this.latencyMs, this.audio.playbackRate) - expected;
        this.metrics.autoDelayMs = this.startDelay.sample(drift * 1000, this.audio.playbackRate, elapsed);
        const result = this.controller.step(drift, elapsed, at);
        this.metrics.driftMs = drift * 1000;
        this.audio.playbackRate = result.rate; this.setState(result.state);
        this.metrics.rate = result.rate;
      }
      if ('mediaSession' in navigator && duration && Number.isFinite(duration) && at - this.lastMediaUpdate > 2000) {
        this.lastMediaUpdate = at;
        try { navigator.mediaSession.setPositionState({ duration, playbackRate: this.audio.playbackRate, position: clamp(this.metrics.position, 0, duration) }); } catch { /* Unsupported on some mobile browsers. */ }
      }
    }
    this.connection.send({ type: 'report', driftMs: this.metrics.driftMs, state: this.metrics.state, ready: this.metrics.ready, autoDelayMs: this.startDelay.delayMs });
    this.onChange({ ...this.metrics });
  }
  private installMediaSession(): void {
    if (!('mediaSession' in navigator)) return;
    const handlers: Partial<Record<MediaSessionAction, MediaSessionActionHandler>> = {
      play: () => { void this.unlock().then(() => this.connection.action('play')).catch(e => this.onError(e.message)); },
      pause: () => this.pause(),
      nexttrack: () => this.connection.action('next'), previoustrack: () => this.connection.action('previous'),
      seekto: details => { if (details.seekTime !== undefined) this.connection.action('seek', { position: details.seekTime }); },
      seekforward: details => this.connection.action('seek', { position: this.metrics.position + (details.seekOffset ?? 10) }),
      seekbackward: details => this.connection.action('seek', { position: Math.max(0, this.metrics.position - (details.seekOffset ?? 10)) })
    };
    for (const [action, handler] of Object.entries(handlers)) try { navigator.mediaSession.setActionHandler(action as MediaSessionAction, handler!); } catch { /* Feature detected per action. */ }
  }
  dispose(): void {
    if (this.disposed) return;
    this.artworkRelease?.(); this.artworkRelease = null;
    this.disposed = true; this.operation++; this.abort?.abort(); this.cancelSchedule();
    if (this.fadeTimer) clearTimeout(this.fadeTimer); this.finishFade?.(); clearInterval(this.controlTimer);
    document.removeEventListener('visibilitychange', this.visibility); window.removeEventListener('pageshow', this.pageShow); window.removeEventListener('online', this.pageShow);
    navigator.mediaDevices?.removeEventListener('devicechange', this.outputChanged);
    this.finishNativeHandoff();
    this.audio.pause(); this.audio.removeAttribute('src'); this.audio.load(); this.bindAudio(this.audio, false);
    if (this.standbyAudio) { this.standbyAudio.pause(); this.standbyAudio.removeAttribute('src'); this.standbyAudio.load(); this.standbyAudio = null; }
    this.loader.dispose(); void this.context?.close();
    if (this.latencyProbe !== this.context) void this.latencyProbe?.close();
    if (this.silentUrl) URL.revokeObjectURL(this.silentUrl);
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none';
      for (const action of ['play','pause','nexttrack','previoustrack','seekto','seekforward','seekbackward']) try { navigator.mediaSession.setActionHandler(action as MediaSessionAction, null); } catch { /* Unsupported. */ }
    }
  }
}
