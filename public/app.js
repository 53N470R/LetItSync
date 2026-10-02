'use strict';
/* LetItSync client.
 *
 * How the sync works
 *  1. Clock: we ping the server every 2 s (and in bursts when tuning). Each pong gives an
 *     estimate of server time; the samples with the lowest round-trip are the most exact,
 *     so the offset is the median of the fastest 30 %.
 *  2. Timeline: the server says "position 0 of this song is heard at server time T".
 *     So where we *should* be right now = (serverNow − T) / 1000 + our tune offset.
 *  3. Lock: every 500 ms we compare the audio element's real position with that target.
 *     A filtered PI loop removes drift with slew-limited playbackRate changes (±1.2 % max).
 *     Seeking is reserved for startup or catastrophic recovery. Seek/start latencies are
 *     learned per device so the jumps land on time; readings are
 *     only taken once the audio is really moving again after a jump, start or stall.
 */

// ------------------------------------------------------------------ utils --
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const store = {
  get(k, d) { try { const v = localStorage.getItem('lis.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('lis.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b); const n = s.length;
  return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0;
};
const fmt = (sec) => {
  sec = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
};
// Recent sync events for the debug report (/api/rooms/<code>/debug). Not shown anywhere.
const dbgEvents = [];
const note = (type, v = null) => { dbgEvents.push([performance.now(), type, v]); if (dbgEvents.length > 20) dbgEvents.shift(); };
const DEBUG_SYNC = new URLSearchParams(location.search).has('syncDebug');
const hue = (str) => { let h = 0; for (const ch of String(str)) h = (h * 31 + ch.codePointAt(0)) % 360; return h; };

const svg = (d, fill = false) => fill
  ? `<svg viewBox="0 0 24 24" fill="currentColor">${d}</svg>`
  : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const I = {
  play: svg('<path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/>', true),
  pause: svg('<rect x="6" y="5" width="4" height="14" rx="1.2"/><rect x="14" y="5" width="4" height="14" rx="1.2"/>', true),
  next: svg('<path d="M5 6.2v11.6a1 1 0 0 0 1.55.83l8.4-5.8a1 1 0 0 0 0-1.66l-8.4-5.8A1 1 0 0 0 5 6.2z"/><rect x="16.5" y="5" width="2.6" height="14" rx="1.2"/>', true),
  prev: svg('<path d="M19 6.2v11.6a1 1 0 0 1-1.55.83l-8.4-5.8a1 1 0 0 1 0-1.66l8.4-5.8A1 1 0 0 1 19 6.2z"/><rect x="4.9" y="5" width="2.6" height="14" rx="1.2"/>', true),
  handle: svg('<path d="M4 7h16M4 12h16M4 17h16"/>'),
  x: svg('<path d="M18 6 6 18M6 6l12 12"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  playNext: svg('<path d="M3 6h11M3 12h7M3 18h7"/><path d="M14 11.5v8l6-4z" fill="currentColor"/>'),
  queueAdd: svg('<path d="M3 6h14M3 12h10M3 18h8M18 13v8M14 17h8"/>'),
  trash: svg('<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5"/>'),
  shuffle: svg('<path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
  upload: svg('<path d="M12 16V4M6 10l6-6 6 6M4 20h16"/>'),
  back: svg('<path d="M15 18l-6-6 6-6"/>'),
  share: svg('<path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7M12 3v12M7 8l5-5 5 5"/>'),
  people: svg('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6 6 0 0 1 3.5 6"/>'),
  headphones: svg('<path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1v-6h3zM3 19a2 2 0 0 0 2 2h1v-6H3z"/>'),
  bluetooth: svg('<path d="m7 7 10 10-5 4V3l5 4L7 17"/>'),
  chev: svg('<path d="m6 9 6 6 6-6"/>'),
  music: svg('<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>'),
  replay: svg('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>'),
};
const EQ = (playing) => `<span class="eq ${playing ? '' : 'paused'}"><i></i><i></i><i></i></span>`;

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/CrOS/.test(ua)) return 'Chromebook';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Device';
}

const cid = store.get('cid') || (() => {
  const id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  store.set('cid', id); return id;
})();

// ------------------------------------------------------------------ state --
const S = {
  name: store.get('name', ''),
  code: null, ws: null, connected: false, you: null, retry: 0, retryTimer: null,
  library: [], libMap: new Map(),
  queue: [], history: [], current: null,
  playback: { playing: false, preparing: false, startedAt: 0, pos: 0, generation: 0 },
  members: [],
  tab: store.get('tab', 'queue'),
  search: '', qsearch: '', sort: store.get('sort', 'new'), openSong: null,
  seekDragging: false, queueDirty: false, loaded: false,
};

const currentSong = () => (S.current ? S.libMap.get(S.current.songId) : null);
const mediaUrl = (s) => `/media/${encodeURIComponent(S.code)}/${s.file}`;
const coverUrl = (s) => `/cover/${encodeURIComponent(S.code)}/${s.cover}`;
function coverHTML(s, cls = '') {
  if (s?.cover) return `<div class="cover ${cls}"><img src="${coverUrl(s)}" alt="" loading="lazy"></div>`;
  if (!s) return `<div class="cover logo ${cls}"><img src="/icons/icon.svg" alt=""></div>`; // nothing playing: show the logo
  const letter = (s.title || '').trim().charAt(0).toUpperCase();
  return `<div class="cover ${cls}" style="--h:${hue(s?.id || 'x')}">${esc(letter)}</div>`;
}
function roomPosition() { // the shared timeline position, without this device's tune offset
  const p = S.playback;
  if (!S.current) return 0;
  const dur = currentSong()?.duration || Infinity;
  return clamp(p.playing ? (Clock.now() - p.startedAt) / 1000 : p.pos, 0, dur);
}

// ------------------------------------------------------------------ clock --
const clockEstimator = new SyncCore.ClockEstimator();
const Clock = {
  offset: 0, rtt: null, samples: [], ready: false, first: null,
  now() { return performance.now() + this.offset; },
  ping() { if (S.ws?.readyState === 1) S.ws.send(JSON.stringify({ type: 'ping', t0: performance.now() })); },
  onPong(m) {
    const localReceive = performance.now();
    const wasReady = this.ready;
    if (!clockEstimator.sample(m.t0, m.t1, Number.isFinite(m.t2) ? m.t2 : m.t1,
      localReceive, Date.now())) return;
    this.offset = clockEstimator.offset;
    this.rtt = clockEstimator.rtt;
    this.samples = clockEstimator.samples;
    this.ready = clockEstimator.ready;
    if (!wasReady && this.ready) {
      if (this.first == null) this.first = this.offset;
      Player.phase.reset();
      Player.tick();
    } else if (wasReady && !this.ready) {
      note('clock-reset');
      Player.phase.reset();
      Player.err = null;
    }
  },
  burst(n = 16, gap = 35) { for (let i = 0; i < n; i++) setTimeout(() => this.ping(), i * gap); },
  precision() { return clockEstimator.precision(); },
};

// ----------------------------------------------------------------- player --
function silentWavUrl() {
  const n = 1600; const buf = new ArrayBuffer(44 + n); const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  w(36, 'data'); v.setUint32(40, n, true);
  for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
const SILENT = silentWavUrl();
const Player = {
  a: new Audio(),
  gate: null,
  unlocked: false, unlocking: false,
  enabled: true,
  manual: store.get('offset', 0),       // ms; + means this device plays further ahead
  autoLat: store.get('autoLat', true),
  autoTune: store.get('autoTune', true),
  keepAwake: store.get('keepAwake', true), // see keepAlive()
  outLat: 0,                            // ms, freshly reported speaker/output delay
  outputKnown: false,
  seekLead: store.get('seekLead', 0.06), // learned: how late a seek lands (s)
  startLead: store.get('startLead', 0.04), // learned: how late play() starts sound (s)
  songKey: null, errs: [], err: null, holdUntil: 0, startupUntil: 0, lastSeek: 0, lastTry: 0, hold: false, unquietOnSeek: false,
  correcting: false, calib: null, startTimer: null, lastTune: null,
  // Position readings on some phones (Android + Bluetooth especially) jump around by 100+ ms even
  // though the sound itself is smooth. `noise` measures that; when it's high we average over a
  // longer window and correct gently instead of chasing every jump.
  noise: 0, tolerance: 0, lastRateChange: 0, lastControlAt: 0,
  phase: new SyncCore.PhaseController(),
  machine: new SyncCore.SyncStateMachine(), syncState: 'IDLE',
  generation: -1, readyGeneration: -1, rawErr: null, acquisitionPending: true,
  recoveryTimer: null,
  jumpFails: 0, // jumps in a row that didn't land; after two, the wait before the next one doubles
  settleSince: 0, moves: [], // see settle()
  early: null, parked: null, // start instant (song position) we started ahead of / parked at
  stats: { jumps: 0, stalls: 0 }, // counted for the debug report only
  preloaded: new Set(), durSent: new Set(), errShown: new Set(),

  state(next) { if (this.machine.transition(next)) this.syncState = next; },

  adj() { return (this.manual + (this.autoLat ? this.outLat : 0)) / 1000; },
  desired() {
    const s = currentSong();
    if (!s) return null;
    const p = S.playback;
    // `start` is where the song (re)starts: 0 for a new song, the resume/seek point otherwise.
    return p.playing
      ? { song: s, playing: true, pos: SyncCore.timelinePosition(p, Clock.now(), this.manual + (this.autoLat ? this.outLat : 0)), start: p.pos || 0, generation: p.generation || 0 }
      : { song: s, playing: false, preparing: !!p.preparing, pos: p.pos, generation: p.generation || 0 };
  },
  target(d) { return d.playing ? SyncCore.timelinePosition(S.playback, Clock.now(), this.manual + (this.autoLat ? this.outLat : 0)) : d.pos; },
  setTime(t) { try { this.a.currentTime = Math.max(0, t); } catch { /* not seekable yet */ } },
  setRate(r) { if (Math.abs(this.a.playbackRate - r) > 0.0004) this.a.playbackRate = r; },
  // Gentle steering: speed moves in small steps and changes at most once per `minGap` ms, because
  // every change can make some phones' audio hiccup.
  steerRate(r, minGap = 1000, step = 0.005) {
    const q = 1 + Math.round((r - 1) / step) * step;
    if (Math.abs(this.a.playbackRate - q) < 0.001) return;
    if (performance.now() - this.lastRateChange < minGap) return;
    this.a.playbackRate = q;
    this.lastRateChange = performance.now();
  },
  noisy() { return this.noise > 0.015; },
  clearStart() { clearTimeout(this.startTimer); this.startTimer = null; },

  // A whisper, not silence: players at exactly 0 volume count as muted, and Android stops
  // treating the browser as a music app. 1/10000 (-80 dB) can't be heard.
  quiet(on) {
    if (Vol.supported) this.a.volume = on ? 0.0001 : Vol.level;
    else this.a.muted = on || Vol.muted;
  },

  // Screen off or app in the background: Android keeps a browser running only while it plays
  // audio. If we paused, Android would put the app to sleep within seconds and it would miss
  // "resume". So while the room is paused (or waiting to start) we keep playing, inaudibly,
  // near the paused spot, and just turn the sound back up when the music is due.
  keepAlive(d, pos) {
    const a = this.a;
    if (!this.hold) { this.hold = true; this.clearStart(); this.quiet(true); }
    const park = d.playing ? Math.max(0, pos) : d.pos;
    const dur = a.duration || d.song.duration || Infinity;
    // Stay near the paused spot and never reach the end (that would count as the song ending).
    if (!a.seeking && (a.currentTime < park - 1 || a.currentTime > park + 30 || a.currentTime > dur - 3)) {
      this.setTime(Math.max(0, Math.min(park, dur - 6)));
    }
    if (a.paused) this.play(null);
    this.setRate(1); this.err = null; this.errs = [];
  },

  endHold(pos, waiting) {
    note('unhold', waiting ? 'paused' : 'play');
    const a = this.a;
    this.hold = false;
    if (waiting) { a.pause(); this.quiet(false); return; } // back on screen while paused: really pause
    // Music is due: jump to the exact spot, and bring the sound back once the jump has landed.
    if (!a.paused) { this.setTime(pos + this.seekLead); this.lastSeek = performance.now(); }
    if (a.seeking) this.unquietOnSeek = true; else this.quiet(false);
    this.errs = []; this.holdUntil = performance.now() + 350;
  },

  stop() {
    clearTimeout(this.recoveryTimer); this.recoveryTimer = null;
    if (this.hold) { this.hold = false; this.quiet(false); }
    this.gate?.release();
    this.clearStart();
    if (!this.a.paused) this.a.pause();
    this.err = null; this.errs = [];
  },

  load(d) {
    note('load');
    this.gate?.release();
    this.early = this.parked = null;
    this.clearStart();
    this.songKey = d.song.id;
    this.errs = []; this.err = null; this.calib = null; this.correcting = false;
    this.phase.reset(); this.lastControlAt = 0;
    this.state('LOADING'); this.readyGeneration = -1;
    this.a.src = mediaUrl(d.song);
    this.a.playbackRate = 1;
    this.a.load();
  },

  play(calib) {
    this.settle(); this.calib = calib; this.correcting = false;
    this.state('ACQUIRING_LOCK');
    this.acquisitionPending = true;
    const now = performance.now();
    this.holdUntil = now + 350;
    this.startupUntil = now + 2000;
    this.setRate(1);
    const p = this.a.play();
    // A refusal while in the background isn't "needs a tap"; we'll know for sure once visible.
    if (p) p.then(() => this.setUnlocked(true)).catch((e) => { if (e.name === 'NotAllowedError' && !document.hidden) this.setUnlocked(false); });
  },

  fireStart() {
    this.startTimer = null;
    const d = this.desired(); const a = this.a;
    if (!d || !d.playing || !this.enabled || !a.paused) return;
    const t = this.target(d) + this.startLead;
    if (t > d.start + 0.03) this.setTime(t); // timer fired late: jump to where we should be
    else if (Math.abs(a.currentTime - d.start) > 0.02) this.setTime(d.start);
    note('start', Math.round((t - d.start) * 1000));
    this.early = d.start; // started ahead of the shared instant on purpose: see tick()
    this.play(a.readyState >= 3 ? 'startLead' : null);
  },

  reportReady(d) {
    if (!d.preparing || !Clock.ready || !this.unlocked || this.a.seeking ||
        this.readyGeneration === d.generation || this.a.readyState < 3 || S.ws?.readyState !== 1) return;
    const a = this.a;
    let buffered = 0;
    for (let i = 0; i < a.buffered.length; i++) {
      if (a.buffered.start(i) <= d.pos && a.buffered.end(i) > d.pos)
        buffered = a.buffered.end(i) - d.pos;
    }
    if (buffered < Math.min(1.5, Math.max(0.1, (a.duration || Infinity) - d.pos))) return;
    this.readyGeneration = d.generation;
    S.ws.send(JSON.stringify({ type: 'ready', generation: d.generation }));
    this.state('READY');
  },

  tick() {
    if (this.unlocking) return;
    const a = this.a;
    const d = this.desired();
    if (!d || !this.enabled || !S.code) { this.stop(); this.state('IDLE'); return; }
    if (this.songKey !== d.song.id) this.load(d);
    if (this.generation !== d.generation) {
      clearTimeout(this.recoveryTimer); this.recoveryTimer = null;
      this.gate?.release(); this.unquietOnSeek = false; this.quiet(false);
      this.generation = d.generation;
      this.acquisitionPending = true;
      this.phase.reset(); this.errs = []; this.err = this.rawErr = null;
      this.lastControlAt = 0; this.clearStart(); this.early = this.parked = null;
      this.setRate(1);
    }
    if (d.preparing) {
      this.gate?.release();
      this.state(a.readyState >= 3 ? 'READY' : 'BUFFERING');
      if (document.hidden && this.unlocked && this.keepAwake) {
        this.reportReady(d); this.keepAlive(d, d.pos); this.state('SUSPENDED'); return;
      }
      if (!a.paused) a.pause();
      if (a.readyState >= 1 && !a.seeking && Math.abs(a.currentTime - d.pos) > 0.05) this.setTime(d.pos);
      this.reportReady(d);
      return;
    }
    if (!Clock.ready || a.readyState < 1) { this.state('BUFFERING'); return; }

    const now = d.playing ? this.target(d) : d.pos;
    const waiting = !d.playing || now < d.start; // paused, or before a shared (re)start instant
    if (document.hidden && this.unlocked && waiting && this.keepAwake) { this.keepAlive(d, now); this.state('SUSPENDED'); return; }
    if (this.hold) this.endHold(now, waiting);

    if (!d.playing) {
      this.gate?.release(); this.state('IDLE');
      this.clearStart(); this.early = this.parked = null;
      if (!a.paused) a.pause();
      if (!a.seeking && Math.abs(a.currentTime - d.pos) > 0.3) this.setTime(d.pos);
      this.setRate(1); this.err = null;
      return;
    }

    const pos = this.target(d);
    const dur = a.duration || d.song.duration || Infinity;
    if (pos >= dur - 0.03) return; // let it finish naturally

    if (pos < d.start) { // before the shared (re)start instant: park at the start point, then start precisely
      this.state('WAITING_FOR_START');
      // fireStart started the sound early, by as long as this phone takes to make it heard: let it
      // run. Pausing it again here restarted it over and over until the shared instant.
      if (this.early === d.start && !a.paused) { this.err = null; return; }
      this.gate?.arm(d.generation, S.playback.startedAt + d.start * 1000 - this.adj() * 1000, Clock.now());
      if (!a.paused) a.pause();
      // Park with one seek. Some phones report a slightly different spot after it, and seeking
      // again on every check turned into a storm of seeks (fireStart corrects the spot anyway).
      if (!a.seeking && this.parked !== d.start && Math.abs(a.currentTime - d.start) > 0.02) { this.setTime(d.start); this.parked = d.start; }
      this.err = null; this.setRate(1);
      const wait = d.start - pos;
      if (this.unlocked && !this.startTimer && wait <= this.startLead + 0.3) {
        this.startTimer = setTimeout(() => this.fireStart(), Math.max(0, (wait - this.startLead) * 1000));
      }
      return;
    }

    if (a.paused) { // should be playing (joined mid-song, buffered, or was interrupted)
      if (this.startTimer) return;
      // Not allowed to play yet (page reopened without a tap): keep trying every few seconds.
      // Installed apps and often-used sites are allowed to start sound on their own.
      if (!this.unlocked) {
        if (performance.now() - this.lastTry < 4000) return;
        this.lastTry = performance.now();
      }
      this.state('ACQUIRING_LOCK');
      this.setTime(pos + this.seekLead + this.startLead);
      note('resume', a.readyState);
      this.play('seekLead');
      this.lastSeek = performance.now();
      return;
    }
    const t = performance.now();
    if (t - this.lastControlAt < SyncCore.SYNC.intervalMs) return;
    this.lastControlAt = t;
    if (a.seeking || t < this.holdUntil) return;
    if (!this.settled(t)) return;
    if (this.acquisitionPending) {
      // Start the acquisition window from usable audio measurements, not play() buffering time.
      this.startupUntil = t + 2500;
      this.acquisitionPending = false;
    }

    const e = a.currentTime - pos; // + = we are ahead of the room
    this.rawErr = e;
    this.errs.push(e);
    if (this.errs.length > 20) this.errs.shift();
    const buffered = a.buffered.length
      ? Math.max(0, a.buffered.end(a.buffered.length - 1) - a.currentTime) : 0;

    if (this.calib) {
      if (this.errs.length < 2) return;
      const em = median(this.errs);
      if (Math.abs(em) < 1.5) {
        const k = this.calib;
        this[k] = clamp(this[k] - em * 0.9, 0, 2.5);
        store.set(k, Math.round(this[k] * 10000) / 10000);
      }
      note(`land:${this.calib}`, Math.round(em * 1000));
      this.calib = null;
      if (SyncCore.shouldHardResync(em, { startup: t <= this.startupUntil, buffered }) &&
          t - this.phase.lastEmergencyAt >= SyncCore.SYNC.emergencyCooldownMs) {
        this.jumpTo(pos);
        return;
      }
      this.errs = [];
      this.phase.reset();
      this.setRate(1);
      return;
    }

    const result = this.phase.update(e, t, {
      startup: t <= this.startupUntil,
      buffered,
    });
    this.err = result.filtered;
    this.noise = result.noise;
    this.tolerance = Math.max(SyncCore.SYNC.deadbandSeconds, Math.min(0.03, result.noise * 2.5));
    this.state(result.state);
    if (DEBUG_SYNC) console.debug('[SYNC]', {
      phaseMs: Math.round(e * 1000), filteredMs: Math.round((result.filtered || 0) * 1000),
      rate: result.rate, commandedRate: result.commanded, rttMs: Clock.rtt,
      clockOffsetMs: Clock.offset, outputCompensationMs: this.manual + (this.autoLat ? this.outLat : 0),
      hardResyncs: this.stats.jumps, state: this.syncState, confidence: result.confidence,
    });
    if (result.hardResync) { this.jumpTo(pos); return; }
    this.correcting = Math.abs(result.rate - 1) > 0.0004;
    this.setRate(result.rate);
  },

  // After a jump, a start or a stall, some phones (Bluetooth especially) hold the position still
  // for half a second or so before the sound really moves. Readings from that pause look like
  // the phone falling behind, and learning from them sent every next jump the wrong way. So
  // measuring waits until the position has moved at normal speed for 0.4 s.
  settle() { this.settleSince = performance.now(); this.moves = []; this.errs = []; this.phase.reset(); },
  settled(t) {
    if (!this.settleSince) return true;
    const a = this.a;
    this.moves.push([t, a.currentTime]);
    while (this.moves.length && t - this.moves[0][0] > 1500) this.moves.shift();
    let old = null;
    for (let i = this.moves.length - 1; i >= 0; i--) if (t - this.moves[i][0] >= 400) { old = this.moves[i]; break; }
    const speed = old ? (a.currentTime - old[1]) / ((t - old[0]) / 1000) / a.playbackRate : 0;
    const waited = t - this.settleSince;
    if ((speed > 0.85 && speed < 1.25) || waited > 4000) { // never wait forever
      this.settleSince = 0; this.moves = [];
      note('settled', Math.round(waited));
      return true;
    }
    return false;
  },

  jumpTo(pos) {
    this.stats.jumps++; note('jump', this.err == null ? null : Math.round(this.err * 1000));
    this.state('RECOVERING'); this.unquietOnSeek = true;
    this.setRate(1);
    const t = performance.now();
    const generation = this.generation;
    const seek = () => {
      this.recoveryTimer = null;
      if (generation !== this.generation || !this.desired()?.playing) return;
      this.setTime(this.target(this.desired()) + this.seekLead);
      this.lastSeek = performance.now();
    };
    if (this.gate?.fadeTo(0, 0.03)) this.recoveryTimer = setTimeout(seek, 30);
    else { this.quiet(true); seek(); }
    this.holdUntil = t + 800;
    this.errs = []; this.calib = 'seekLead';
    this.phase.reset(t);
  },

  relock() { // re-measure without introducing a mid-song seek
    this.errs = []; this.correcting = false; this.err = null;
    this.phase.reset();
    this.lastTune = Date.now();
  },

  unlock() {
    if (this.unlocked || this.unlocking || !this.enabled) return;
    this.unlocking = true;
    if (!this.gate) this.gate = new SyncAudioGate(this.a);
    this.gate.unlock();
    measureLatency();
    const a = this.a;
    const d = this.desired();
    // Mid-song: start the real track right inside the tap. Otherwise play a blip of silence
    // so the browser lets us start music later without another tap.
    const midSong = d?.playing && Clock.ready && a.readyState >= 1 && this.songKey === d.song.id && this.target(d) > d.start;
    if (midSong) this.setTime(this.target(d) + this.seekLead + this.startLead);
    else a.src = SILENT;
    let settled = false;
    const done = (ok, err) => {
      if (settled) return;
      settled = true;
      this.unlocking = false;
      this.lastUnlockError = err ? `${err.name}: ${err.message}` : null;
      if (!midSong) { a.pause(); this.songKey = null; }
      this.errs = []; this.holdUntil = performance.now() + 350;
      if (ok) this.setUnlocked(true);
      this.tick();
    };
    // Only NotAllowedError means "blocked"; an interrupted play still proves we're allowed.
    const p = a.play();
    if (!p) { done(true); return; }
    p.then(() => done(true), (e) => done(e.name !== 'NotAllowedError', e));
    setTimeout(() => done(true), 1500); // still buffering: the browser didn't refuse, so we're allowed
  },

  setUnlocked(v) {
    if (this.unlocked === v) return;
    this.unlocked = v;
    renderListenBanner(); sendStatus(); renderTune();
  },

  listening() { return this.enabled && this.unlocked; },
};

if (store.get('ctrlVersion', 1) < 2) {
  store.set('ctrlVersion', 2); store.set('fragile', false);
  if (Player.seekLead > 0.3) { Player.seekLead = 0.06; store.set('seekLead', 0.06); }
  if (Player.startLead > 0.3) { Player.startLead = 0.04; store.set('startLead', 0.04); }
}
Player.a.preload = 'auto';
Player.a.setAttribute('playsinline', '');
if ('preservesPitch' in Player.a) Player.a.preservesPitch = true;
Player.a.addEventListener('ended', () => {
  if (Player.hold) { Player.tick(); return; } // the inaudible keep-alive ran out, not the real song
  if (S.current && Player.songKey === S.current.songId) cmd('ended', { qid: S.current.qid });
});
// After returning from the inaudible keep-alive, the sound comes back once the jump has landed.
Player.a.addEventListener('seeked', () => {
  if (!Player.unquietOnSeek) return;
  Player.unquietOnSeek = false;
  if (!Player.hold) { Player.gate?.fadeTo(1, 0.04); Player.quiet(false); }
});
Player.a.addEventListener('loadedmetadata', () => {
  const s = currentSong();
  if (s && Player.songKey === s.id && !s.duration && Number.isFinite(Player.a.duration) && !Player.durSent.has(s.id)) {
    Player.durSent.add(s.id);
    cmd('duration', { songId: s.id, duration: Player.a.duration });
  }
  Player.tick();
});
// With the screen off, timers barely run, so the next song must start from events alone.
Player.a.addEventListener('canplay', () => Player.tick());
// Playing audio reports its progress ~4 times a second even when timers are asleep.
// In the background that's also our heartbeat: ping the clock, report status, and reconnect if
// the connection dropped, because timers can be delayed by a minute or more there.
let bgBeat = 0;
Player.a.addEventListener('timeupdate', () => {
  if (!document.hidden) return;
  Player.tick();
  const t = performance.now();
  if (t - bgBeat < 2000) return;
  bgBeat = t;
  if (S.code && S.ws?.readyState === 3) connect();
  Clock.ping(); sendStatus();
});
Player.a.addEventListener('seeking', () => Player.settle());
Player.a.addEventListener('playing', () => { note('playing'); Player.holdUntil = performance.now() + 300; Player.errs = []; });
Player.a.addEventListener('waiting', () => {
  Player.stats.stalls++; note('stall');
  Player.settle();
});
Player.a.addEventListener('error', () => {
  const s = currentSong();
  if (!s || Player.songKey !== s.id || Player.errShown.has(s.id)) return;
  Player.errShown.add(s.id);
  toast(`This device can't play “${s.title}” (unsupported format?)`, true);
});

let latencyContext = null;
let latencyGeneration = 0;
async function measureLatency(recreate = false) {
  const generation = ++latencyGeneration;
  const previousLead = Player.outLat;
  const wasKnown = Player.outputKnown;
  const C = window.AudioContext || window.webkitAudioContext;
  if (recreate) {
    Player.outLat = 0;
    Player.outputKnown = false;
    Player.phase.reset();
  }
  if (!C || !('outputLatency' in C.prototype)) {
    Player.outLat = 0;
    Player.outputKnown = false;
    Player.phase.reset();
    renderTune();
    return;
  }
  try {
    const gatedContext = Player.gate?.context;
    if (recreate && latencyContext && latencyContext !== gatedContext) {
      const old = latencyContext;
      latencyContext = null;
      old.close().catch(() => {});
    }
    if (gatedContext && gatedContext.state !== 'closed') {
      if (latencyContext && latencyContext !== gatedContext) latencyContext.close().catch(() => {});
      latencyContext = gatedContext;
    }
    else if (!latencyContext || latencyContext.state === 'closed') {
      const options = { latencyHint: 'interactive' };
      if (Player.a.sinkId && 'sinkId' in C.prototype) options.sinkId = Player.a.sinkId;
      latencyContext = new C(options);
    }
    await latencyContext.resume().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (generation !== latencyGeneration) return;
    // Include graph latency only when this context actually renders the media element.
    const reported = SyncCore.outputLeadMs(latencyContext);
    const graphLead = gatedContext === latencyContext && Number.isFinite(latencyContext.baseLatency)
      ? latencyContext.baseLatency * 1000 : 0;
    const lead = reported == null ? null : Math.round(reported + graphLead);
    if (lead != null) {
      Player.outLat = lead;
      Player.outputKnown = true;
    } else {
      Player.outLat = 0;
      Player.outputKnown = false;
    }
    if (Player.outLat !== previousLead || Player.outputKnown !== wasKnown) {
      Player.phase.reset();
      if (Math.abs(Player.outLat - previousLead) >= 30) {
        Player.acquisitionPending = true;
        Player.calib = null;
      }
    }
    renderTune();
  } catch { /* ignore */ }
}

if (navigator.mediaDevices?.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', () => measureLatency(true));
}
Player.a.addEventListener('sinkchange', () => measureLatency(true));
setInterval(() => { if (Player.unlocked) measureLatency(); }, 30000);

setInterval(() => Player.tick(), 100);

// Any tap inside a room unlocks audio for this device (browsers require a gesture).
for (const ev of ['pointerup', 'click', 'keydown']) {
  document.addEventListener(ev, () => { if (Player.enabled && !Player.unlocked) Player.unlock(); }, true);
}

// ------------------------------------------------------------------ socket --
// One id per open page: when this page reconnects, the server drops its old connection
// instead of listing the same phone twice.
const PAGE_ID = Math.random().toString(36).slice(2, 12);

function connect() {
  clearTimeout(S.retryTimer);
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const q = new URLSearchParams({ room: S.code, name: S.name, cid, sid: PAGE_ID, device: deviceName() });
  const ws = new WebSocket(`${proto}://${location.host}/ws?${q}`);
  S.ws = ws;
  ws.onopen = () => { S.connected = true; S.retry = 0; Player.readyGeneration = -1; Clock.burst(12); renderConn(); sendStatus(); Player.tick(); };
  ws.onmessage = (e) => { if (S.ws !== ws) return; let m; try { m = JSON.parse(e.data); } catch { return; } onMessage(m); };
  ws.onclose = (e) => {
    if (S.ws !== ws) return;
    S.connected = false; renderConn();
    if (e.code === 4004) return; // handled via the error message
    if (S.code) S.retryTimer = setTimeout(connect, Math.min(8000, 400 * 2 ** S.retry++));
  };
}

function onMessage(m) {
  switch (m.type) {
    case 'pong': Clock.onPong(m); break;
    case 'welcome':
      S.you = m.you;
      // A reconnect may follow a server restart, which establishes a new timeline epoch.
      S.playback.generation = -1;
      Player.generation = -1; Player.readyGeneration = -1;
      break;
    case 'error': {
      const code = S.code;
      if (m.deleted) forgetRoom(code);
      leaveRoom();
      showHomeError(m.error || `Could not join ${code}.`);
      break;
    }
    case 'library':
      S.loaded = true;
      S.library = m.songs || [];
      S.libMap = new Map(S.library.map((s) => [s.id, s]));
      renderLibrary(); renderQueue(); renderMini();
      break;
    case 'state': {
      const prevQid = S.current?.qid;
      if (!SyncCore.acceptPlaybackUpdate(S.playback, m.playback, prevQid, m.current?.qid)) break;
      S.queue = m.queue || []; S.history = m.history || [];
      S.current = m.current || null;
      S.playback = m.playback || { playing: false, preparing: false, startedAt: 0, pos: 0, generation: 0 };
      if (S.current?.qid !== prevQid) onSongChange();
      renderLibrary(); // "Queued" tags and the playing marker depend on the queue
      renderQueue(); renderMini(); renderMembers(); updateMediaSession();
      Player.tick();
      break;
    }
    case 'members':
      S.members = m.members || [];
      renderMembers(); renderTune();
      break;
    case 'activity':
      toast(m.text);
      break;
  }
}

function onSongChange() {
  if (Player.autoTune) Clock.burst(16, 30);
  Player.errs = [];
}

function cmd(action, extra = {}) {
  if (S.ws?.readyState !== 1) { toast('Reconnecting… try again in a second', true); return false; }
  S.ws.send(JSON.stringify({ type: 'cmd', action, ...extra }));
  return true;
}

function sendStatus() {
  if (S.ws?.readyState !== 1) return;
  S.ws.send(JSON.stringify({
    type: 'status', listening: Player.listening(),
    err: Player.err == null ? null : Math.round(Player.err * 10000) / 10,
    offset: Player.manual, lat: Player.autoLat && Player.outputKnown ? Player.outLat : null,
    rtt: Clock.rtt == null ? null : Math.round(Clock.rtt),
    dbg: syncDebug(),
  }));
}

// Numbers for /api/rooms/<code>/debug, to see what a faraway phone's sync is doing. Not shown anywhere.
function syncDebug() {
  const a = Player.a; const d = Player.desired();
  const ms = (s) => (s == null || !Number.isFinite(s) ? null : Math.round(s * 1000));
  return {
    ua: navigator.userAgent.slice(0, 160), hidden: document.hidden,
    playing: !!d?.playing, paused: a.paused, ready: a.readyState, rate: a.playbackRate,
    commandedRate: Player.phase.commanded, state: Player.syncState, confidence: Player.phase.confidence,
    generation: Player.generation, hardResyncs: Player.stats.jumps,
    audioContext: Player.gate?.state || 'unavailable',
    cur: ms(a.currentTime), target: d?.playing ? ms(Player.target(d)) : null,
    rawPhase: ms(Player.rawErr), filteredPhase: ms(Player.err), err: ms(Player.err),
    noise: ms(Player.noise), noisy: Player.noisy(), tol: ms(Player.tolerance),
    seekLead: ms(Player.seekLead), startLead: ms(Player.startLead), jumpFails: Player.jumpFails,
    manual: Player.manual, autoLat: Player.autoLat, outLat: Player.outputKnown ? Player.outLat : null,
    rtt: Clock.rtt == null ? null : Math.round(Clock.rtt), samples: Clock.samples.length, ...Player.stats,
    raw: Player.errs.slice(-20).map((x) => Math.round(x * 1000)),
    ahead: a.buffered.length ? ms(a.buffered.end(a.buffered.length - 1) - a.currentTime) : null,
    clk: Clock.first == null ? null : Math.round(Clock.offset - Clock.first),
    clockRaw: clockEstimator.rawOffset, clockFiltered: Clock.offset,
    rtts: Clock.samples.slice(-10).map((x) => Math.round(x.rtt)),
    net: navigator.connection ? `${navigator.connection.effectiveType}/${navigator.connection.rtt}/${navigator.connection.downlink}` : null,
    ev: dbgEvents.map(([t, type, v]) => [Math.round((performance.now() - t) / 100) / 10, type, v]),
  };
}
setInterval(() => { Clock.ping(); sendStatus(); }, 2000);

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (!S.code) return;
  if (document.visibilityState === 'visible') {
    if (S.ws?.readyState !== 1 && S.ws?.readyState !== 0) connect();
    if (hiddenAt && Date.now() - hiddenAt > 15000) {
      clockEstimator.reset(); Clock.offset = 0; Clock.rtt = null; Clock.samples = []; Clock.ready = false;
      Player.phase.reset(); Player.state('SUSPENDED');
    }
    Player.gate?.resume();
    Clock.burst(8);
    if (Player.unlocked) measureLatency();
  } else hiddenAt = Date.now();
  Player.tick(); // going to the background while paused starts the inaudible keep-alive right away
});
window.addEventListener('pagehide', () => { Player.clearStart(); Player.state('SUSPENDED'); });
window.addEventListener('pageshow', (event) => {
  if (!event.persisted || !S.code) return;
  clockEstimator.reset(); Clock.offset = 0; Clock.rtt = null; Clock.samples = []; Clock.ready = false;
  Player.phase.reset(); Player.state('SUSPENDED'); Player.gate?.resume(); Clock.burst(8);
  if (S.ws?.readyState !== 1 && S.ws?.readyState !== 0) connect();
  Player.tick();
});
// Mobile data drops and comes back often on the road: reconnect as soon as it's back.
window.addEventListener('online', () => { if (S.code && S.ws?.readyState !== 1 && S.ws?.readyState !== 0) connect(); });


// ------------------------------------------------------------ extra icons --
Object.assign(I, {
  volume: svg('<path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>'),
  volumeLow: svg('<path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/>'),
  mute: svg('<path d="M11 5 6 9H3v6h3l5 4z"/><path d="m16 9 5 6M21 9l-5 6"/>'),
  sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
  moon: svg('<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>'),
  chevDown: svg('<path d="m6 9 6 6 6-6"/>'),
  chevUp: svg('<path d="m18 15-6-6-6 6"/>'),
  list: svg('<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>'),
  check: svg('<path d="M20 6 9 17l-5-5"/>'),
  login: svg('<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3"/>'),
  door: svg('<path d="M13 4h3a2 2 0 0 1 2 2v14M2 20h3M13 20h9M10 12v.01M13 4.56v16.16a.5.5 0 0 1-.63.49L6 19.8V5.46a1 1 0 0 1 .76-.97l5-1.25a1 1 0 0 1 1.24.97z"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  library: svg('<path d="m16 6 4 14M12 6v14M8 8v12M4 4v16"/>'),
  sliders: svg('<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>'),
  more: svg('<circle cx="5" cy="12" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><circle cx="19" cy="12" r="1.2" fill="currentColor"/>'),
  leave: svg('<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 16l-4-4 4-4M6 12h10"/>'),
});

const inputFocused = () => ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName) && document.activeElement.type !== 'range';
function setFill(r) {
  const min = Number(r.min) || 0; const max = Number(r.max) || 100;
  r.style.setProperty('--p', `${max > min ? ((Number(r.value) - min) / (max - min)) * 100 : 0}%`);
}

// ------------------------------------------------------------------ theme --
const lightMQ = matchMedia('(prefers-color-scheme: light)');
const currentTheme = () => document.documentElement.dataset.theme || (lightMQ.matches ? 'light' : 'dark');
function renderTheme() {
  const t = currentTheme();
  $$('.theme-btn').forEach((b) => {
    b.innerHTML = t === 'dark' ? I.sun : I.moon;
    b.title = t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
  });
  $('#themeColor').content = t === 'dark' ? '#0a0a0a' : '#ffffff';
  paintPlayerColor();
}
$$('.theme-btn').forEach((b) => b.addEventListener('click', () => {
  const t = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
  store.set('theme', t);
  renderTheme();
}));
lightMQ.addEventListener?.('change', renderTheme);

// ----------------------------------------------------------------- volume --
// Volume is per device (it isn't shared with the room). iPhones ignore page volume,
// so there we show a hint to use the hardware buttons and keep only the mute button.
const Vol = {
  level: clamp(Number(store.get('volume', 1)) || 0, 0, 1),
  muted: !!store.get('muted', false),
  supported: (() => { try { const a = new Audio(); a.volume = 0.5; return Math.abs(a.volume - 0.5) < 0.01; } catch { return false; } })(),
};
function applyVolume() {
  Player.a.volume = Vol.level;
  Player.a.muted = Vol.muted;
  store.set('volume', Vol.level); store.set('muted', Vol.muted);
  renderVolume();
}

function renderVolume() {
  const pct = Math.round(Vol.level * 100);
  const off = Vol.muted || pct === 0;
  $$('.volume-row').forEach((row) => {
    const r = $('.vol-range', row);
    if (document.activeElement !== r) r.value = Vol.muted ? 0 : pct;
    setFill(r);
    $('.vol-val', row).textContent = off ? 'Off' : `${pct}%`;
    const btn = $('.mute-btn', row);
    btn.innerHTML = off ? I.mute : pct < 50 ? I.volumeLow : I.volume;
    btn.title = Vol.muted ? 'Unmute' : 'Mute';
    btn.setAttribute('aria-label', btn.title);
    if (!Vol.supported) { r.classList.add('hidden'); $('.vol-val', row).classList.add('hidden'); $('.vol-note', row).classList.remove('hidden'); }
  });
}
$$('.volume-row').forEach((row) => {
  $('.vol-range', row).addEventListener('input', (e) => {
    Vol.level = Number(e.target.value) / 100;
    Vol.muted = false;
    applyVolume();
  });
  $('.mute-btn', row).addEventListener('click', () => {
    Vol.muted = !Vol.muted;
    if (!Vol.muted && Vol.level === 0) Vol.level = 0.5;
    applyVolume();
  });
});

// ------------------------------------------------------------ home screen --
function showScreen(id) {
  $('#home').classList.toggle('hidden', id !== 'home');
  $('#room').classList.toggle('hidden', id !== 'room');
}
function showHomeError(msg) { $('#homeError').textContent = msg || ''; }

// Room codes: 3-12 characters, any language or symbol, not case sensitive (same rules as the server).
const CODE_MIN = 3, CODE_MAX = 12;
const sanitizeCode = (v) => String(v ?? '').normalize('NFKC').replace(/\p{C}/gu, '').replace(/\s+/g, ' ').trim().toUpperCase();
const codeOk = (c) => { const n = [...c].length; return n >= CODE_MIN && n <= CODE_MAX; };
const CODE_HELP = `Room codes are ${CODE_MIN} to ${CODE_MAX} characters.`;
for (const inp of [$('#joinCode'), $('#customCode')]) inp.addEventListener('input', () => showHomeError(''));
$('#nameInput').value = S.name;
$('#nameInput').addEventListener('input', (e) => { S.name = e.target.value.trim().slice(0, 24); store.set('name', S.name); showHomeError(''); });

$$('.seg-btn').forEach((b) => b.addEventListener('click', () => {
  $$('.seg-btn').forEach((x) => x.classList.toggle('active', x === b));
  $('#joinPanel').classList.toggle('hidden', b.dataset.mode !== 'join');
  $('#createPanel').classList.toggle('hidden', b.dataset.mode !== 'create');
  showHomeError('');
}));
$$('input[name=codeKind]').forEach((r) => r.addEventListener('change', () => {
  const custom = $('input[name=codeKind]:checked').value === 'custom';
  $('#customField').classList.toggle('hidden', !custom);
  if (custom) $('#customCode').focus();
}));

function needName() {
  if (S.name) return false;
  showHomeError('Enter your name first.');
  $('#nameInput').focus();
  return true;
}

async function joinRoom(code) {
  if (needName()) return;
  code = sanitizeCode(code);
  if (!codeOk(code)) { showHomeError(CODE_HELP); return; }
  const btn = $('#joinBtn'); btn.disabled = true;
  try {
    const r = await fetch(`/api/rooms/${encodeURIComponent(code)}`);
    if (r.status === 404) { showHomeError(`There's no room ${code}. Check the code, or create it.`); return; }
    if (!r.ok) throw new Error();
    enterRoom(code);
  } catch { showHomeError("Can't reach the server. Check your connection."); }
  finally { btn.disabled = false; }
}

async function createRoom() {
  if (needName()) return;
  const custom = $('input[name=codeKind]:checked').value === 'custom';
  const code = custom ? sanitizeCode($('#customCode').value) : '';
  if (custom && !codeOk(code)) { showHomeError(CODE_HELP); return; }
  const btn = $('#createBtn'); btn.disabled = true;
  try {
    const r = await fetch('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { showHomeError(j.error || 'Could not create the room.'); return; }
    enterRoom(j.code);
  } catch { showHomeError("Can't reach the server. Check your connection."); }
  finally { btn.disabled = false; }
}

$('#joinBtn').addEventListener('click', () => joinRoom($('#joinCode').value));
$('#joinCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom($('#joinCode').value); });
$('#createBtn').addEventListener('click', createRoom);
$('#customCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') createRoom(); });

const roomInfo = new Map(); // code -> { songs, members } or null when the room is gone
const forgetRoom = (code) => store.set('recent', store.get('recent', []).filter((c) => c !== code));
let openRecent = null;

function renderRecent() {
  const recent = store.get('recent', []);
  if (!recent.includes(openRecent)) openRecent = null;
  $('#recentWrap').classList.toggle('hidden', !recent.length);
  $('#recentList').innerHTML = recent.map((c) => `
    <li class="recent-row ${openRecent === c ? 'open' : ''}" data-code="${esc(c)}">
      <button class="recent-main" data-join="${esc(c)}" title="Join ${esc(c)}">
        <b class="recent-code">${esc(c)}</b>
        <span class="recent-meta" data-meta="${esc(c)}"></span>
        <span class="recent-go">${I.chev}</span>
      </button>
      <button class="icon-btn sm recent-more" data-more="${esc(c)}" aria-label="More options for ${esc(c)}" aria-expanded="${openRecent === c}" title="More">${I.more}</button>
      <div class="recent-actions">
        <button class="act" data-leave="${esc(c)}">${I.leave}Leave room</button>
        <button class="act danger" data-delete="${esc(c)}">${I.trash}Delete room</button>
      </div>
    </li>`).join('');
  // Fill in each room's song count and who's in it right now.
  for (const c of recent) {
    fetch(`/api/rooms/${encodeURIComponent(c)}`).then((r) => (r.ok ? r.json() : r.status === 404 ? null : Promise.reject())).then((j) => {
      roomInfo.set(c, j);
      const el = $(`[data-meta="${CSS.escape(c)}"]`);
      if (!el) return;
      el.textContent = !j ? 'Room no longer exists'
        : `${j.songs} song${j.songs === 1 ? '' : 's'}${j.members ? ` · ${j.members} in the room now` : ''}`;
      const del = $(`[data-delete="${CSS.escape(c)}"]`);
      if (del && !j) del.classList.add('hidden'); // nothing left to delete
    }).catch(() => {});
  }
}

async function leaveRecent(code) {
  const ok = await confirmDialog(`Leave room ${code}?`,
    'It will be removed from your recent rooms. The room and its songs stay for everyone else, and you can rejoin any time with the code.',
    'Leave room');
  if (!ok) return;
  forgetRoom(code);
  renderRecent();
  toast(`Left room ${code}`);
}

async function deleteRoom(code) {
  const info = roomInfo.get(code);
  const songs = info ? `${info.songs} song${info.songs === 1 ? '' : 's'}` : 'all songs';
  const people = info?.members ? ` ${info.members} ${info.members === 1 ? 'person is' : 'people are'} in it right now and will be sent back to the home screen.` : '';
  const ok = await confirmDialog(`Delete room ${code} for everyone?`,
    `This permanently deletes the room, its ${songs}, the queue and history.${people} This can't be undone.`,
    'Delete room');
  if (!ok) return;
  try {
    const r = await fetch(`/api/rooms/${encodeURIComponent(code)}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: S.name }) });
    if (!r.ok && r.status !== 404) throw new Error((await r.json().catch(() => ({}))).error);
    forgetRoom(code);
    renderRecent();
    toast(`Room ${code} deleted`);
  } catch (e) {
    toast(e.message || "Couldn't delete the room. Check your connection.", true);
  }
}

$('#recentList').addEventListener('click', (e) => {
  const t = (sel) => e.target.closest(sel);
  if (t('[data-more]')) { const c = t('[data-more]').dataset.more; openRecent = openRecent === c ? null : c; renderRecent(); return; }
  if (t('[data-leave]')) { leaveRecent(t('[data-leave]').dataset.leave); return; }
  if (t('[data-delete]')) { deleteRoom(t('[data-delete]').dataset.delete); return; }
  if (t('[data-join]')) joinRoom(t('[data-join]').dataset.join);
});

function enterRoom(code) {
  S.code = code;
  S.loaded = false;
  S.library = []; S.libMap = new Map(); S.queue = []; S.history = []; S.current = null; S.members = [];
  S.playback = { playing: false, startedAt: 0, pos: 0 }; S.openSong = null;
  store.set('recent', [code, ...store.get('recent', []).filter((c) => c !== code)].slice(0, 6));
  history.replaceState(null, '', `/#/${encodeURIComponent(code)}`);
  $('#roomCode').textContent = code;
  showHomeError('');
  showScreen('room');
  switchTab(S.tab);
  connect(); // connect first: a drawing error must never stop the room from loading
  try { renderAll(); } catch (e) { console.error('Render failed', e); }
}

function leaveRoom() {
  closePlayer(true);
  S.code = null;
  clearTimeout(S.retryTimer);
  const ws = S.ws; S.ws = null;
  if (ws) { ws.onclose = null; ws.close(); }
  S.connected = false;
  Player.stop();
  Player.a.removeAttribute('src'); Player.a.load(); Player.songKey = null;
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
  closeSheet();
  history.replaceState(null, '', '/');
  renderRecent();
  showScreen('home');
}
$('#leaveBtn').addEventListener('click', leaveRoom);

// ------------------------------------------------------------------- tabs --
const TABS = ['queue', 'library', 'tune'];
function switchTab(t) {
  if (!TABS.includes(t)) t = 'queue';
  S.tab = t; store.set('tab', t);
  $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  $$('.tab-page').forEach((p) => p.classList.toggle('active', p.id === `tab-${t}`));
  $('.tabs').style.setProperty('--tab-i', TABS.indexOf(t)); // slides the underline across
  $('#main').scrollTop = 0;
  if (t === 'tune') renderTune();
}
$$('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
document.addEventListener('click', (e) => {
  const g = e.target.closest('[data-goto]');
  if (g) { e.preventDefault(); closePlayer(); switchTab(g.dataset.goto); }
});

// --------------------------------------------------------- shared controls --
function togglePlay() {
  if (S.playback.playing) cmd('pause');
  else if (S.current || S.queue.length || S.history.length) cmd('play'); // empty queue: the room loops recently played
  else if (S.library.length) cmd('addMany', { songIds: S.library.map((s) => s.id), shuffle: true });
  else { closePlayer(); switchTab('library'); }
}
const playIcon = () => (S.playback.playing ? I.pause : I.play);

// ------------------------------------------------------------ mini player --
let miniKey = null; // which song the small artwork is showing, so it only flips on a real change
function renderMini() {
  const s = currentSong();
  $('#miniCover').outerHTML = coverHTML(s, 'sm').replace('class="cover', 'id="miniCover" class="cover');
  if (miniKey !== (s?.id || null)) {
    miniKey = s?.id || null;
    const c = $('#miniCover');
    c.classList.add('swap');
    // Drop the class again, or it would block the "breathing" animation afterwards.
    setTimeout(() => c.classList.remove('swap'), 600);
  }
  $('#miniTitle').textContent = s ? s.title : 'Nothing playing';
  $('#miniArtist').textContent = s ? (s.artist || 'Unknown artist')
    : S.queue.length ? `${S.queue.length} song${S.queue.length === 1 ? '' : 's'} queued. Press play.`
      : S.library.length ? 'Pick a song in the Library' : 'Upload songs in the Library';
  $('#playBtn').innerHTML = playIcon();
  $('#playBtn').setAttribute('aria-label', S.playback.playing ? 'Pause' : 'Play');
  document.body.classList.toggle('playing', S.playback.playing); // lets effects key off playback
  $('#mini').classList.toggle('playing', S.playback.playing); // artwork breathes while playing
  $('#np').classList.toggle('playing', S.playback.playing);
  renderListenBanner();
  renderPlayer();
}
$('#prevBtn').innerHTML = I.prev;
$('#nextBtn').innerHTML = I.next;
$('#playBtn').addEventListener('click', (e) => { e.stopPropagation(); togglePlay(); });
$('#prevBtn').addEventListener('click', (e) => { e.stopPropagation(); cmd('prev'); });
$('#nextBtn').addEventListener('click', (e) => { e.stopPropagation(); cmd('next'); });
$('#mini').addEventListener('click', () => openPlayer());
$('#mini').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) openPlayer(); });

// No "tap to turn on sound" banner: the player keeps trying on its own, and any tap anywhere
// in the room also turns sound on.
function renderListenBanner() {}

// ---------------------------------------------------- full-screen player --
const NP = { open: false, artKey: null, colorKey: null, hsl: null, seeking: false };

function openPlayer() {
  if (NP.open || !S.code) return;
  NP.open = true;
  const np = $('#np');
  np.classList.add('open'); np.setAttribute('aria-hidden', 'false');
  history.pushState({ np: true }, '');
  renderPlayer(); tickProgress();
  setTimeout(() => $('#npClose').focus({ preventScroll: true }), 50);
}
function closePlayer(fromHistory = false) {
  if (!NP.open) return;
  NP.open = false;
  const np = $('#np');
  np.classList.remove('open'); np.setAttribute('aria-hidden', 'true');
  if (!fromHistory && history.state?.np) history.back();
}
window.addEventListener('popstate', () => { if (NP.open) closePlayer(true); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && NP.open) closePlayer();
  if (e.key === ' ' && S.code && !inputFocused() && !e.target.closest?.('button')) { e.preventDefault(); togglePlay(); }
});

// Swipe down on the player to close it.
(() => {
  let y0 = null;
  $('#np').addEventListener('pointerdown', (e) => { if (!e.target.closest('input, button')) y0 = e.clientY; });
  $('#np').addEventListener('pointerup', (e) => { if (y0 != null && e.clientY - y0 > 110) closePlayer(); y0 = null; });
  $('#np').addEventListener('pointercancel', () => { y0 = null; });
})();

$('#npClose').innerHTML = I.chevDown;
$('#npQueueBtn').innerHTML = I.list;
$('#npShuffle').innerHTML = I.shuffle;
$('#npPrev').innerHTML = I.prev;
$('#npNext').innerHTML = I.next;
$('#npPeople').innerHTML = I.people;
$('#npClose').addEventListener('click', () => closePlayer());
$('#npQueueBtn').addEventListener('click', () => { closePlayer(); switchTab('queue'); });
$('#npPlay').addEventListener('click', togglePlay);
$('#npPrev').addEventListener('click', () => cmd('prev'));
$('#npNext').addEventListener('click', () => cmd('next'));
$('#npShuffle').addEventListener('click', () => { if (cmd('shuffle')) toast('Queue shuffled'); });
$('#npPeople').addEventListener('click', openSheet);
$('#npUpNext').addEventListener('click', () => { closePlayer(); switchTab('queue'); });

const npSeek = $('#npSeek');
npSeek.addEventListener('input', () => { NP.seeking = true; setFill(npSeek); $('#npCur').textContent = fmt(Number(npSeek.value)); });
npSeek.addEventListener('change', () => { NP.seeking = false; cmd('seek', { pos: Number(npSeek.value) }); });

function renderPlayer() {
  if (!S.code) return;
  const s = currentSong();
  $('#npRoom').textContent = S.code;
  const artKey = s ? `${s.id}:${s.cover || ''}` : ''; // cover may arrive later (found online)
  if (NP.artKey !== artKey) {
    NP.artKey = artKey;
    const art = $('#npArt');
    art.classList.toggle('logo', !s);
    if (s?.cover) { art.innerHTML = `<img src="${coverUrl(s)}" alt="">`; art.style.removeProperty('--h'); }
    else if (!s) { art.innerHTML = '<img src="/icons/icon.svg" alt="">'; }
    else { art.textContent = s.title.trim().charAt(0).toUpperCase(); art.style.setProperty('--h', hue(s.id)); }
  }
  $('#npTitle').textContent = s ? s.title : 'Nothing playing';
  $('#npArtist').textContent = s ? [s.artist || 'Unknown artist', s.album].filter(Boolean).join(' · ')
    : S.queue.length ? 'Press play to start the queue' : 'Add songs from the Library';
  $('#npPlay').innerHTML = playIcon();
  $('#npPlay').setAttribute('aria-label', S.playback.playing ? 'Pause' : 'Play');
  $('#npNext').disabled = !S.current && !S.queue.length && !S.history.length;
  $('#npPrev').disabled = !S.current && !S.history.length;
  $('#npShuffle').disabled = S.queue.length < 2;
  npSeek.max = Math.max(1, Math.floor(s?.duration || 0));
  npSeek.disabled = !s?.duration;
  $('#npDur').textContent = fmt(s?.duration || 0);

  const n = S.queue[0] && S.libMap.get(S.queue[0].songId);
  $('#npUpNext').classList.toggle('hidden', !n);
  if (n) $('#npUpNext').innerHTML = `${coverHTML(n, 'sm')}<div class="txt"><span class="label">Up next</span>
    <div class="t">${esc(n.title)}</div><div class="a">${esc(n.artist || 'Unknown artist')}</div></div>`;
  updatePlayerColor(s);
}

// Tint the player with the album art's main colour, like most music apps.
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b); const min = Math.min(r, g, b); const l = (max + min) / 2;
  if (max === min) return [0, 0, l * 100];
  const d = max - min; const sat = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [Math.round(h * 60), sat * 100, l * 100];
}
function updatePlayerColor(s) {
  const key = s ? `${s.id}:${s.cover || ''}` : '';
  if (NP.colorKey === key) return;
  NP.colorKey = key;
  NP.hsl = s ? [hue(s.id), 28, 32] : null;
  paintPlayerColor();
  if (!s?.cover) return;
  const img = new Image();
  img.onload = () => {
    if (NP.colorKey !== key) return;
    try {
      const c = document.createElement('canvas'); c.width = c.height = 16;
      const x = c.getContext('2d'); x.drawImage(img, 0, 0, 16, 16);
      const d = x.getImageData(0, 0, 16, 16).data;
      // Weight saturated pixels higher so a colourful cover doesn't average to grey.
      let r = 0, g = 0, b = 0, w = 0;
      for (let i = 0; i < d.length; i += 4) {
        const [, sat] = rgbToHsl(d[i], d[i + 1], d[i + 2]);
        const wt = 0.2 + sat / 100;
        r += d[i] * wt; g += d[i + 1] * wt; b += d[i + 2] * wt; w += wt;
      }
      NP.hsl = rgbToHsl(r / w, g / w, b / w);
      paintPlayerColor();
    } catch { /* keep fallback */ }
  };
  img.src = coverUrl(s);
}
function paintPlayerColor() {
  const np = $('#np');
  if (!NP.hsl) { np.style.setProperty('--np-color', 'var(--bg-3)'); return; }
  const [h, sat] = NP.hsl;
  const light = currentTheme() === 'light';
  np.style.setProperty('--np-color', light
    ? `hsl(${h} ${Math.min(sat, 55)}% 84%)`
    : `hsl(${h} ${Math.min(sat, 65)}% ${clamp(NP.hsl[2], 22, 34)}%)`);
}

// ------------------------------------------------------------------ queue --
const skelRows = (n) => Array.from({ length: n }, () => `<li class="row skel"><div class="cover sm"></div><div class="txt"><span class="sk w1"></span><span class="sk w2"></span></div></li>`).join('');

function renderQueue() {
  if (!S.code) return;
  if (Drag.active) { S.queueDirty = true; return; }
  if (!S.loaded) {
    $('#nowCard').innerHTML = `<div class="cover md skel"></div><div class="info skel"><span class="sk w2"></span><span class="sk w3"></span><span class="sk w1"></span></div>`;
    $('#queueList').innerHTML = skelRows(3); $('#historyList').innerHTML = '';
    $$('#queueEmpty, #historyEmpty').forEach((el) => el.classList.add('hidden'));
    return;
  }
  S.queueDirty = false;

  const s = currentSong();
  $('#nowCard').innerHTML = s ? `
    ${coverHTML(s, 'md')}
    <div class="info">
      <div class="label state-label">${EQ(S.playback.playing)} ${S.playback.playing ? 'Now playing' : 'Paused'}</div>
      <div class="t">${esc(s.title)}</div>
      <div class="a">${esc(s.artist || 'Unknown artist')}</div>
      ${S.current.by ? `<div class="by">Added by ${esc(S.current.by)}</div>` : ''}
    </div>
    <span class="open-hint" title="Open player">${I.chevUp}</span>` : `
    <div class="info now-empty"><b>Nothing playing</b>${S.queue.length
      ? 'Press play to start the queue.'
      : S.library.length ? 'Pick a song in the <a href="#" data-goto="library">Library</a>, or press play to shuffle everything.'
        : 'Upload songs in the <a href="#" data-goto="library">Library</a> and they’ll be queued here.'}</div>`;

  // Search box: filter Up next and Recently played. Dragging is off while filtered (positions would be wrong).
  const qTerms = S.qsearch.toLowerCase().split(/\s+/).filter(Boolean);
  const qMatch = (song) => !qTerms.length || qTerms.every((t) => `${song.title} ${song.artist} ${song.album}`.toLowerCase().includes(t));
  const shownQueue = S.queue.filter((q) => { const s = S.libMap.get(q.songId); return s && qMatch(s); });
  $('#tab-queue').classList.toggle('searching', qTerms.length > 0);
  $('#queueCount').textContent = qTerms.length ? `${shownQueue.length} of ${S.queue.length}` : (S.queue.length ? S.queue.length : '');
  $('#shuffleBtn').innerHTML = `${I.shuffle} Shuffle`;
  $('#shuffleBtn').disabled = S.queue.length < 2;
  $('#clearQueueBtn').classList.toggle('hidden', !S.queue.length);
  $('#queueEmpty').classList.toggle('hidden', S.queue.length > 0 || qTerms.length > 0);
  $('#queueList').innerHTML = shownQueue.map((q) => {
    const song = S.libMap.get(q.songId);
    if (!song) return '';
    return `<li class="row" data-qid="${esc(q.qid)}">
      ${coverHTML(song, 'sm')}
      <div class="txt" data-act="playQueued" title="Play now"><div class="t">${esc(song.title)}</div>
        <div class="a">${esc(song.artist || 'Unknown artist')}${q.by ? ` · added by ${esc(q.by)}` : ''}</div></div>
      <div class="acts"><button class="icon-btn" data-act="removeQueue" aria-label="Remove from queue" title="Remove from queue (stays in Library)">${I.x}</button></div>
      <div class="handle" aria-label="Drag to reorder" title="Drag to reorder">${I.handle}</div>
    </li>`;
  }).join('');

  const hist = [...S.history].reverse().filter((q) => { const s = S.libMap.get(q.songId); return s && qMatch(s); });
  $('#historyEmpty').classList.toggle('hidden', hist.length > 0 || qTerms.length > 0);
  $('#queueNoMatch').classList.toggle('hidden', !(qTerms.length && !shownQueue.length && !hist.length));
  $('#clearHistoryBtn').classList.toggle('hidden', !hist.length);
  $('#historyList').innerHTML = hist.map((q) => {
    const song = S.libMap.get(q.songId);
    if (!song) return '';
    return `<li class="row" data-hqid="${esc(q.qid)}">
      ${coverHTML(song, 'sm')}
      <div class="txt" data-act="playHistory" title="Play again now"><div class="t">${esc(song.title)}</div><div class="a">${esc(song.artist || 'Unknown artist')}</div></div>
      <div class="acts">
        <button class="icon-btn" data-act="histNext" aria-label="Play next" title="Play next">${I.playNext}</button>
        <button class="icon-btn" data-act="histAdd" aria-label="Add to queue" title="Add to end of queue">${I.plus}</button>
      </div>
      <div class="handle" aria-label="Drag into the queue" title="Drag into the queue">${I.handle}</div>
    </li>`;
  }).join('');
}

$('#queueSearch').addEventListener('input', (e) => { S.qsearch = e.target.value.trim(); renderQueue(); });

$('#nowCard').addEventListener('click', (e) => { if (!e.target.closest('a') && S.current) openPlayer(); });

$('#queueList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]'); const li = e.target.closest('li[data-qid]');
  if (!b || !li) return;
  const qid = li.dataset.qid;
  if (b.dataset.act === 'playQueued') cmd('playQueued', { qid });
  if (b.dataset.act === 'removeQueue' && cmd('removeQueue', { qid })) {
    const title = S.libMap.get(S.queue.find((q) => q.qid === qid)?.songId)?.title;
    S.queue = S.queue.filter((q) => q.qid !== qid); li.remove();
    toast(`Removed “${title || 'song'}” from the queue. It's still in the Library.`);
    renderLibrary();
  }
});
$('#historyList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]'); const li = e.target.closest('li[data-hqid]');
  if (!b || !li) return;
  const qid = li.dataset.hqid;
  const title = S.libMap.get(S.history.find((q) => q.qid === qid)?.songId)?.title || 'Song';
  if (b.dataset.act === 'playHistory') cmd('playHistory', { qid });
  if (b.dataset.act === 'histNext' && cmd('fromHistory', { qid, to: 0 })) toast(`“${title}” plays next`);
  if (b.dataset.act === 'histAdd' && cmd('fromHistory', { qid })) toast(`“${title}” added to the queue`);
});
$('#shuffleBtn').addEventListener('click', () => cmd('shuffle'));
$('#deleteAllBtn').addEventListener('click', async () => {
  const ids = S.library.map((s) => s.id);
  if (!ids.length) return;
  const n = `${ids.length} song${ids.length === 1 ? '' : 's'}`;
  if (await confirmDialog(`Delete all ${n}?`,
    `This permanently deletes every song in this room's Library, queue and recently played, for everyone. This can't be undone.`,
    'Delete all')) cmd('removeAll', { songIds: ids });
});
$('#clearQueueBtn').addEventListener('click', async () => {
  if (await confirmDialog('Clear the queue?', 'Removes every upcoming song for everyone. The songs stay in the Library.', 'Clear')) cmd('clearQueue');
});
$('#clearHistoryBtn').addEventListener('click', () => cmd('clearHistory'));

// ---------------------------------------------------------- drag and drop --
// Pointer-based so it works the same with a finger or a mouse. Grab the handle.
const Drag = {
  active: false, s: null, raf: 0,
  start(e, handle) {
    const li = handle.closest('li.row');
    if (!li || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    const fromHistory = li.parentElement.id === 'historyList';
    const qList = $('#queueList');
    const r = li.getBoundingClientRect();
    const ghost = document.createElement('ul');
    ghost.className = 'drag-ghost list';
    ghost.style.width = `${r.width}px`;
    ghost.appendChild(li.cloneNode(true));
    document.body.appendChild(ghost);
    const ph = document.createElement('li');
    ph.className = 'placeholder';
    ph.style.height = `${r.height}px`;
    if (fromHistory) { li.classList.add('drag-src'); qList.classList.add('dragging-into'); }
    else { li.after(ph); li.style.display = 'none'; }
    this.s = { li, id: li.dataset.qid || li.dataset.hqid, fromHistory, ghost, ph, dy: e.clientY - r.top, left: r.left, y: e.clientY };
    this.active = true;
    document.body.classList.add('dragging');
    try { handle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    this.onMove = (ev) => this.move(ev);
    this.onUp = () => this.end(false);
    this.onCancel = () => this.end(true);
    window.addEventListener('pointermove', this.onMove);
    window.addEventListener('pointerup', this.onUp);
    window.addEventListener('pointercancel', this.onCancel);
    navigator.vibrate?.(8);
    this.move(e);
    const loop = () => { this.autoScroll(); this.raf = requestAnimationFrame(loop); };
    this.raf = requestAnimationFrame(loop);
  },
  move(e) {
    const s = this.s; if (!s) return;
    s.y = e.clientY;
    s.ghost.style.transform = `translate(${s.left}px, ${e.clientY - s.dy}px)`;
    this.place();
  },
  place() {
    const s = this.s; const qList = $('#queueList');
    if (s.fromHistory && s.y > qList.getBoundingClientRect().bottom + 30) { s.ph.remove(); return; }
    let before = null;
    for (const it of qList.children) {
      if (it === s.ph || it === s.li || !it.classList.contains('row')) continue;
      const r = it.getBoundingClientRect();
      if (s.y < r.top + r.height / 2) { before = it; break; }
    }
    if (before) { if (s.ph.nextSibling !== before) qList.insertBefore(s.ph, before); }
    else if (qList.lastElementChild !== s.ph) qList.appendChild(s.ph);
  },
  autoScroll() {
    const s = this.s; if (!s) return;
    const main = $('#main');
    const r = main.getBoundingClientRect();
    const bottom = Math.min(r.bottom, $('#mini').getBoundingClientRect().top);
    const edge = 70;
    let v = 0;
    if (s.y < r.top + edge) v = -Math.ceil((r.top + edge - s.y) / 5);
    else if (s.y > bottom - edge) v = Math.ceil((s.y - (bottom - edge)) / 5);
    if (v) { main.scrollTop += clamp(v, -18, 18); this.place(); }
  },
  end(cancel) {
    const s = this.s; if (!s) return;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('pointermove', this.onMove);
    window.removeEventListener('pointerup', this.onUp);
    window.removeEventListener('pointercancel', this.onCancel);
    const qList = $('#queueList');
    let to = -1;
    if (!cancel && s.ph.parentNode === qList) {
      const kids = [...qList.children].filter((el) => el === s.ph || (el.classList.contains('row') && el !== s.li));
      to = kids.indexOf(s.ph);
    }
    s.ghost.remove(); s.ph.remove();
    s.li.classList.remove('drag-src'); s.li.style.display = '';
    qList.classList.remove('dragging-into');
    document.body.classList.remove('dragging');
    this.active = false; this.s = null;

    if (to >= 0) {
      if (s.fromHistory) {
        const h = S.history.find((q) => q.qid === s.id);
        if (h && cmd('fromHistory', { qid: s.id, to })) {
          S.history = S.history.filter((q) => q !== h);
          S.queue.splice(to, 0, { ...h, qid: `tmp-${h.qid}`, by: S.name });
        }
      } else {
        const from = S.queue.findIndex((q) => q.qid === s.id);
        if (from >= 0 && from !== to && cmd('moveQueue', { qid: s.id, to })) {
          const [it] = S.queue.splice(from, 1);
          S.queue.splice(to, 0, it);
        }
      }
    }
    renderQueue();
  },
};
document.addEventListener('pointerdown', (e) => {
  const h = e.target.closest('.handle');
  if (h && !Drag.active) Drag.start(e, h);
});

// ---------------------------------------------------------------- library --
function filteredLibrary() {
  const terms = S.search.toLowerCase().split(/\s+/).filter(Boolean);
  const list = S.library.filter((s) => {
    if (!terms.length) return true;
    const hay = `${s.title} ${s.artist} ${s.album} ${s.addedBy}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
  const by = (k) => (a, b) => (a[k] || '').localeCompare(b[k] || '', undefined, { sensitivity: 'base' });
  if (S.sort === 'title') list.sort(by('title'));
  else if (S.sort === 'artist') list.sort((a, b) => by('artist')(a, b) || by('title')(a, b));
  else list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  return list;
}

function renderLibrary() {
  if (!S.code) return;
  if (!S.loaded) {
    $('#libList').innerHTML = skelRows(6);
    $$('#libEmpty, #libNoMatch').forEach((el) => el.classList.add('hidden'));
    $('#libCount').textContent = 'Loading songs…';
    return;
  }
  const list = filteredLibrary();
  const playingId = S.current?.songId;
  const queued = new Set(S.queue.map((q) => q.songId));
  $('#libCount').textContent = `${S.library.length} song${S.library.length === 1 ? '' : 's'}${S.search ? ` · ${list.length} found` : ''}`;
  $('#libEmpty').classList.toggle('hidden', S.library.length > 0);
  $('#libNoMatch').classList.toggle('hidden', !(S.library.length && !list.length));
  $('#shuffleAllBtn').disabled = !list.length;
  $('#shuffleAllBtn').innerHTML = `${I.shuffle} ${S.search ? 'Shuffle results' : 'Shuffle all'}`;
  $('#deleteAllBtn').classList.toggle('hidden', !S.library.length);
  $('#deleteAllBtn').innerHTML = `${I.trash} Delete all`;
  $('#libList').innerHTML = list.map((s) => {
    const playing = s.id === playingId;
    const inQ = queued.has(s.id);
    return `<li class="row ${S.openSong === s.id ? 'open' : ''} ${playing ? 'playing' : ''}" data-sid="${esc(s.id)}">
      ${coverHTML(s, 'sm')}
      <div class="txt" data-act="toggle">
        <div class="t">${playing ? EQ(S.playback.playing) + ' ' : ''}${esc(s.title)}</div>
        <div class="a">${esc(s.artist || 'Unknown artist')}${s.album ? ` · ${esc(s.album)}` : ''}${inQ ? '<span class="tag">Queued</span>' : ''}</div>
      </div>
      <span class="dur">${s.duration ? fmt(s.duration) : ''}</span>
      <div class="acts">
        ${inQ
          ? `<button class="icon-btn on" data-act="unqueue" aria-label="Remove from queue" title="In the queue. Tap to remove (stays in Library)">${I.check}</button>`
          : `<button class="icon-btn" data-act="addQueue" aria-label="Add to queue" title="Add to queue">${I.plus}</button>`}
        <button class="icon-btn chev" data-act="toggle" aria-label="More actions">${I.chev}</button>
      </div>
      <div class="lib-actions">
        <button class="act primary" data-act="playNow">${I.play}Play now</button>
        <button class="act" data-act="playNext">${I.playNext}Play next</button>
        ${inQ
          ? `<button class="act" data-act="unqueue">${I.x}Remove from queue</button>`
          : `<button class="act" data-act="addQueue">${I.queueAdd}Add to queue</button>`}
        <button class="act danger" data-act="removeSong">${I.trash}Delete song</button>
      </div>
    </li>`;
  }).join('');
}

$('#libList').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]'); const li = e.target.closest('li[data-sid]');
  if (!b || !li) return;
  const id = li.dataset.sid; const s = S.libMap.get(id); if (!s) return;
  switch (b.dataset.act) {
    case 'toggle': {
      const was = S.openSong === id;
      $$('#libList li.open').forEach((x) => x.classList.remove('open'));
      S.openSong = was ? null : id;
      li.classList.toggle('open', !was);
      break;
    }
    case 'playNow': cmd('playNow', { songId: id }); break;
    case 'playNext':
      if (S.current?.songId === id) toast(`“${s.title}” is playing right now`);
      else if (cmd('playNext', { songId: id })) toast(`“${s.title}” plays next`);
      break;
    case 'addQueue':
      if (S.current?.songId === id) toast(`“${s.title}” is playing right now`);
      else if (cmd('addQueue', { songId: id })) toast(`Added “${s.title}” to the queue`);
      break;
    case 'unqueue': if (cmd('unqueueSong', { songId: id })) toast(`Removed “${s.title}” from the queue. It's still in the Library.`); break;
    case 'removeSong':
      if (await confirmDialog('Delete this song?', `“${s.title}” will be deleted from this room's Library and queue for everyone.`, 'Delete')) cmd('removeSong', { songId: id });
      break;
  }
});

$('#searchIco').innerHTML = I.search;
$('#uploadIco').innerHTML = I.upload;
$('#searchInput').addEventListener('input', (e) => { S.search = e.target.value.trim(); renderLibrary(); });
$('#sortSelect').value = S.sort;
$('#sortSelect').addEventListener('change', (e) => { S.sort = e.target.value; store.set('sort', S.sort); renderLibrary(); });
$('#shuffleAllBtn').addEventListener('click', () => {
  const ids = filteredLibrary().map((s) => s.id);
  if (ids.length && cmd('addMany', { songIds: ids, shuffle: true })) toast(`Shuffled ${ids.length} song${ids.length === 1 ? '' : 's'} into the queue`);
});

// uploads
const AUDIO_RE = /\.(mp3|m4a|aac|mp4|flac|wav|ogg|oga|opus|webm|weba)$/i;
$('#uploadBtn').addEventListener('click', () => $('#fileInput').click());
$('#libEmptyUpload').addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', (e) => { uploadFiles(e.target.files); e.target.value = ''; });

function uploadFiles(fileList) {
  const files = [...fileList].filter((f) => f.type.startsWith('audio/') || AUDIO_RE.test(f.name));
  if (!files.length) { toast("Those don't look like audio files", true); return; }
  const code = S.code;
  let i = 0; let added = 0; const skipped = [];
  const next = () => {
    if (i >= files.length) return Promise.resolve();
    const f = files[i++];
    return uploadOne(code, f).then((r) => { added += r.added || 0; skipped.push(...(r.skipped || [])); }, (err) => skipped.push(`${f.name}: ${err}`)).then(next);
  };
  Promise.all([next(), next(), next()]).then(() => {
    if (skipped.length) toast(skipped.length === 1 ? skipped[0] : `${skipped.length} files skipped (already here, or unreadable)`, true);
    if (added) toast(`Uploaded ${added} song${added === 1 ? '' : 's'} and added ${added === 1 ? 'it' : 'them'} to the queue`);
  });
}

function uploadOne(code, file) {
  return new Promise((resolve, reject) => {
    const el = document.createElement('div');
    el.className = 'upload-item';
    el.innerHTML = `<div>${esc(file.name)}</div><div class="bar"><i></i></div>`;
    $('#uploads').appendChild(el);
    const bar = el.querySelector('i');
    const fd = new FormData();
    fd.append('by', S.name);
    fd.append('files', file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/rooms/${encodeURIComponent(code)}/upload`);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) bar.style.width = `${(e.loaded / e.total) * 100}%`; };
    xhr.onload = () => {
      let j = {}; try { j = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) {
        el.classList.add('done'); bar.style.width = '100%';
        setTimeout(() => el.remove(), 1200);
        resolve(j);
      } else {
        el.classList.add('fail'); setTimeout(() => el.remove(), 4000);
        reject(j.error || 'upload failed');
      }
    };
    xhr.onerror = () => { el.classList.add('fail'); setTimeout(() => el.remove(), 4000); reject('network error'); };
    xhr.send(fd);
  });
}

// drag files from the desktop onto the page
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => { if (!S.code || !hasFiles(e)) return; dragDepth++; $('#dropOverlay').classList.remove('hidden'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#dropOverlay').classList.add('hidden'); } });
window.addEventListener('dragover', (e) => { if (S.code && hasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', (e) => {
  if (!S.code || !hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; $('#dropOverlay').classList.add('hidden');
  closePlayer(); switchTab('library');
  uploadFiles(e.dataTransfer.files);
});

// ------------------------------------------------------------------- tune --
const range = $('#offsetRange');
function setManual(v) {
  Player.manual = clamp(Math.round(v), -500, 500);
  store.set('offset', Player.manual);
  Player.errs = [];
  renderOffset(); sendStatus();
}
function renderOffset() {
  const v = Player.manual;
  $('#offsetVal').textContent = `${v > 0 ? '+' : ''}${v}`;
  if (Number(range.value) !== v) range.value = v;
  setFill(range);
  renderPresets();
}
range.addEventListener('input', () => setManual(Number(range.value)));
$('#offsetReset').addEventListener('click', () => setManual(0));

// Starting points for common setups. Bluetooth earphones play sound late, so this phone
// starts that much earlier. It only moves the same manual slider: the sync itself is untouched.
const PRESET_KEY = 'outPreset';
function renderPresets() {
  const cur = store.get(PRESET_KEY, '');
  $$('#outPresets .chip').forEach((c) => {
    c.classList.toggle('on', c.dataset.preset === cur && Number(c.dataset.offset) === Player.manual);
  });
}
// Phones sometimes swallow the click on small buttons, so the tap itself is handled too.
let presetAt = 0;
function pickPreset(c) {
  if (!c || performance.now() - presetAt < 400) return; // one tap, one change
  presetAt = performance.now();
  const ms = Number(c.dataset.offset);
  store.set(PRESET_KEY, c.dataset.preset);
  setManual(ms);
  toast(`Starting point: ${c.textContent.trim()} (${ms > 0 ? '+' : ''}${ms} ms)`);
}
$('#outPresets').addEventListener('click', (e) => pickPreset(e.target.closest('.chip')));
let tapFrom = null;
$('#outPresets').addEventListener('touchstart', (e) => {
  const t = e.changedTouches[0];
  tapFrom = { x: t.clientX, y: t.clientY };
}, { passive: true });
$('#outPresets').addEventListener('touchend', (e) => {
  const c = e.target.closest('.chip');
  const t = e.changedTouches[0];
  // A finger that travelled was scrolling the page, not choosing.
  if (!c || !tapFrom || Math.hypot(t.clientX - tapFrom.x, t.clientY - tapFrom.y) > 12) return;
  e.preventDefault(); // also stops the browser's slower follow-up click
  pickPreset(c);
}, { passive: false });

const autoTuneT = $('#autoTuneToggle'); const autoLatT = $('#autoLatToggle');
autoTuneT.checked = Player.autoTune;
autoLatT.checked = Player.autoLat;
autoTuneT.addEventListener('change', () => { Player.autoTune = autoTuneT.checked; store.set('autoTune', Player.autoTune); });
const keepAwakeT = $('#keepAwakeToggle');
keepAwakeT.checked = Player.keepAwake;
keepAwakeT.addEventListener('change', () => { Player.keepAwake = keepAwakeT.checked; store.set('keepAwake', Player.keepAwake); });
autoLatT.addEventListener('change', () => { Player.autoLat = autoLatT.checked; store.set('autoLat', Player.autoLat); Player.errs = []; Player.phase.reset(); sendStatus(); renderTune(); });
$('#tuneNowBtn').addEventListener('click', () => {
  // Re-test from scratch: leave steady mode; it comes back by itself if this phone still stutters.
  measureLatency();
  Clock.burst(24, 30);
  const btn = $('#tuneNowBtn'); btn.disabled = true; btn.textContent = 'Tuning…';
  setTimeout(() => {
    Player.relock();
    btn.disabled = false; btn.textContent = 'Tune now';
    const p = Clock.precision();
    toast(`Tuned. Clock accurate to ±${p == null ? '?' : Math.max(1, Math.round(p))} ms`);
    renderTune();
  }, 1000);
});

const errClass = (ms) => (ms == null ? 'dim' : Math.abs(ms) < 15 ? 'good' : Math.abs(ms) < 40 ? 'ok' : 'bad');

function renderTune() {
  if (!S.code || S.tab !== 'tune') return;
  renderOffset();
  const errMs = Player.err == null ? null : Player.err * 1000;
  const p = Clock.precision();
  let big = '…'; let title; let sub; let cls = 'dim';
  if (!Player.unlocked) { title = 'Sound is off'; sub = 'Tap anywhere once so your browser allows this device to play sound.'; }
  else if (!Clock.ready) { title = 'Syncing'; sub = 'Measuring the clock…'; }
  else if (!S.playback.playing || errMs == null) {
    big = `${Math.max(1, Math.round(p))}`; cls = 'good';
    title = S.playback.playing ? 'Locking on' : 'Ready';
    sub = `Clock matched to within ${Math.max(1, Math.round(p))} ms. Playback lines up as soon as music plays.`;
  } else {
    big = `${Math.round(Math.abs(errMs))}`;
    cls = Player.noisy() ? errClass(Math.max(0, Math.abs(errMs) - Player.tolerance * 1000)) : errClass(errMs);
    title = cls === 'good' ? 'In sync' : cls === 'ok' ? 'Nearly in sync' : 'Catching up';
    sub = Math.abs(errMs) < 1 ? 'Right on the room’s timing.' : `${Math.round(Math.abs(errMs))} ms ${errMs > 0 ? 'ahead of' : 'behind'} the room’s timing.`;
    if (Player.noisy()) sub += ' This phone’s timing readings are jumpy (common with Bluetooth), so it corrects gently instead of jumping.';
  }
  $('#syncDot').className = `dot ${{ good: 'good', ok: 'ok-c', bad: 'bad-c', dim: '' }[cls]}`;
  const bigEl = $('#syncBig');
  if (bigEl.textContent !== big) { bigEl.textContent = big; bigEl.classList.remove('pop'); void bigEl.offsetWidth; bigEl.classList.add('pop'); }
  $('.sync-num').classList.toggle('hidden', big === '…'); // no number yet: show only the status text
  $('#syncTitle').textContent = title;
  $('#syncSub').textContent = sub;

  $('#latText').textContent = Player.outLat
    ? `This device reports ${Player.outLat} ms of speaker delay${Player.autoLat ? ', and it’s being corrected.' : '.'}`
    : 'Makes up for the speaker delay this device reports (not every browser does).';
  $('#lastTune').textContent = Player.lastTune ? `Last tuned at ${new Date(Player.lastTune).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}` : '';

  $('#syncList').innerHTML = S.members.length ? S.members.map((m) => {
    const c = hears(m) ? errClass(m.err) : 'dim';
    return `<li><span class="name">${esc(m.name)}${m.id === S.you ? ' (you)' : ''} <span>· ${esc(m.device)}</span></span>
      <span class="ms ${c}-t">${!hears(m) ? 'sound off' : m.err == null ? 'measuring' : `${Math.round(Math.abs(m.err))} ms`}</span></li>`;
  }).join('') : '<li class="muted">Nobody here yet.</li>';
}

// ---------------------------------------------------------------- members --
// Whether a person can hear the music. Your own line comes from this device directly, so it
// is right away instead of one server update later.
const hears = (m) => (m.id === S.you ? Player.listening() : m.listening);

function renderConn() {
  $('#connDot').className = `dot ${S.connected ? 'ok' : 'bad'}`;
  $('#statusBtn').title = S.connected ? 'People in this room' : 'Reconnecting…';
}
function renderMembers() {
  const listening = S.members.filter(hears).length;
  $('#memberCount').textContent = S.members.length;
  $('#listenCount').innerHTML = `${I.headphones}${listening}`;
  $('#statusBtn').setAttribute('aria-label', `${S.members.length} in room, ${listening} listening`);
  // What each person's line says, in the order that matters: can they hear it, are they
  // together with everyone else, and is their signal holding up.
  const state = (m) => {
    if (!hears(m)) return { cls: 'dim-t', text: m.id === S.you ? 'Tap the screen once to turn sound on' : 'No sound on their device' };
    if (!S.playback.playing) return { cls: 'good-t', text: 'Ready' };
    if (m.err == null) return { cls: 'dim-t', text: 'Lining up…' };
    const ms = Math.round(Math.abs(m.err));
    if (ms < 15) return { cls: 'good-t', text: 'In sync', rank: 0 };
    if (ms < 40) return { cls: 'ok-t', text: `${ms} ms out`, rank: 1 };
    return { cls: 'bad-t', text: `Catching up · ${ms} ms`, rank: 2 };
  };
  const inSync = S.members.filter((m) => hears(m) && m.err != null && Math.abs(m.err) < 15).length;
  $('#sheetSummary').textContent = !S.playback.playing ? (listening ? 'Nothing playing' : 'Nobody has sound on')
    : listening ? `${inSync} of ${listening} in sync` : 'Nobody has sound on';
  // You stay first; after that, whoever needs attention comes before everyone who is fine.
  const order = (m) => (m.id === S.you ? -100 : !hears(m) ? -3 : -(state(m).rank ?? 0));
  $('#peopleList').innerHTML = [...S.members].sort((a, b) => order(a) - order(b) || a.joinedAt - b.joinedAt).map((m) => {
    const st = state(m);
    const weak = hears(m) && m.rtt != null && m.rtt > 400 ? ' · weak signal' : '';
    return `<li>
      <div class="avatar" style="--h:${hue(m.name)}">${esc(m.name.charAt(0).toUpperCase())}</div>
      <div class="who"><b>${esc(m.name)}${m.id === S.you ? ' (you)' : ''}</b><span class="${st.cls}">${esc(st.text)}${weak}</span></div>
      <span class="badge ${hears(m) ? 'on' : ''}">${hears(m) ? `${I.headphones} Listening` : 'Sound off'}</span>
    </li>`;
  }).join('');
}
function openSheet() {
  renderMembers();
  $('#sheetBackdrop').classList.remove('hidden');
  requestAnimationFrame(() => $('#sheet').classList.add('open'));
  $('#sheet').setAttribute('aria-hidden', 'false');
}
function closeSheet() {
  $('#sheet').classList.remove('open');
  $('#sheet').setAttribute('aria-hidden', 'true');
  $('#sheetBackdrop').classList.add('hidden');
}
$('#statusBtn').addEventListener('click', openSheet);
$('#sheetBackdrop').addEventListener('click', closeSheet);

// Drag the sheet by its handle (or header): it follows the finger and closes when pulled
// down far enough or flicked; otherwise it springs back.
(() => {
  const sheet = $('#sheet'); const backdrop = $('#sheetBackdrop');
  let y0 = null; let dy = 0; let t0 = 0;
  sheet.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.sheet-grip, .sheet-head')) return;
    y0 = e.clientY; dy = 0; t0 = performance.now();
    sheet.style.transition = 'none';
    try { sheet.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  sheet.addEventListener('pointermove', (e) => {
    if (y0 == null) return;
    const raw = e.clientY - y0;
    dy = raw > 0 ? raw : raw / 6; // a little give upwards, full follow downwards
    sheet.style.transform = `translateY(${dy}px)`;
    backdrop.style.opacity = String(Math.max(0.15, 1 - Math.max(0, dy) / 350));
  });
  const end = () => {
    if (y0 == null) return;
    const flick = dy > 30 && dy / Math.max(1, performance.now() - t0) > 0.6;
    y0 = null;
    sheet.style.transition = '';
    backdrop.style.opacity = '';
    if (dy > 110 || flick) {
      sheet.style.transform = 'translateY(105%)'; // keep sliding down from where it is
      closeSheet();
      setTimeout(() => { sheet.style.transform = ''; }, 320);
    } else {
      sheet.style.transform = ''; // spring back up
    }
  };
  sheet.addEventListener('pointerup', end);
  sheet.addEventListener('pointercancel', end);
})();

// ----------------------------------------------------------------- share --
$('#codeBtn').addEventListener('click', async () => {
  const url = `${location.origin}/r/${encodeURIComponent(S.code)}`;
  const text = `Join my LetItSync room: ${S.code}`;
  if (navigator.share) { try { await navigator.share({ title: 'LetItSync', text, url }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  try { await navigator.clipboard.writeText(`${text}\n${url}`); toast('Invite link copied'); }
  catch { toast(`Room code: ${S.code}`); }
});

// ------------------------------------------------------------ media session --
function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const s = currentSong();
  try {
    navigator.mediaSession.metadata = s ? new MediaMetadata({
      // While the room is paused a phone in the background keeps playing inaudibly (see keepAlive),
      // so Chrome's notification icon still says "playing". The text tells the truth instead.
      title: S.playback.playing ? s.title : `⏸ Paused · ${s.title}`, artist: s.artist || '',
      album: s.album || `LetItSync · ${S.code}`,
      artwork: s.cover ? [{ src: coverUrl(s), sizes: '512x512' }] : [{ src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
    }) : null;
    navigator.mediaSession.playbackState = s ? (S.playback.playing ? 'playing' : 'paused') : 'none';
  } catch { /* ignore */ }
}
if ('mediaSession' in navigator) {
  // Chrome shows ⏸ whenever this phone is playing, which includes the inaudible keep-alive
  // during a room pause. So both buttons mean "switch it": ⏸ on a paused room resumes it. A ▶
  // while the room is already playing means this phone is silent, so it just turns sound on
  // (a notification tap counts as a tap, so the browser allows it).
  const h = {
    play: () => { if (S.playback.playing) { Player.unlock(); Player.tick(); } else togglePlay(); },
    pause: () => togglePlay(),
    nexttrack: () => cmd('next'), previoustrack: () => cmd('prev'),
    seekto: (d) => cmd('seek', { pos: d.seekTime }) };
  for (const [k, fn] of Object.entries(h)) { try { navigator.mediaSession.setActionHandler(k, fn); } catch { /* unsupported */ } }
}

// ------------------------------------------------------------- UI helpers --
function toast(text, err = false) {
  const el = document.createElement('div');
  el.className = `toast${err ? ' err' : ''}`;
  el.textContent = text;
  const box = $('#toasts');
  box.appendChild(el);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, err ? 4200 : 2600);
}

function confirmDialog(title, text, ok = 'OK') {
  return new Promise((resolve) => {
    $('#dialogTitle').textContent = title;
    $('#dialogText').textContent = text;
    $('#dialogOk').textContent = ok;
    const d = $('#dialog'); d.classList.remove('hidden');
    const done = (v) => { d.classList.add('hidden'); $('#dialogOk').onclick = $('#dialogCancel').onclick = d.onclick = null; resolve(v); };
    $('#dialogOk').onclick = () => done(true);
    $('#dialogCancel').onclick = () => done(false);
    d.onclick = (e) => { if (e.target === d) done(false); };
  });
}

function renderAll() { renderMini(); renderQueue(); renderLibrary(); renderMembers(); renderConn(); renderTune(); }

// Progress bars, preloading and live stats.
function tickProgress() {
  if (!S.code) return;
  const s = currentSong();
  const pos = roomPosition();
  $('#miniBar').style.width = s?.duration ? `${(pos / s.duration) * 100}%` : '0%';
  if (NP.open && !NP.seeking) {
    npSeek.value = Math.floor(pos); setFill(npSeek);
    $('#npCur').textContent = fmt(pos);
  }
}
setInterval(() => {
  if (!S.code) return;
  tickProgress();
  const s = currentSong();
  const pos = roomPosition();
  // Warm the cache with the next song so the switch is instant on every device. On a slow
  // connection it waits until the current song is fully downloaded, so the two don't compete.
  const nxt = S.queue[0] && S.libMap.get(S.queue[0].songId);
  const b = Player.a.buffered;
  const haveAll = Player.songKey === s?.id && b.length > 0 && b.end(b.length - 1) >= (Player.a.duration || Infinity) - 1;
  if (nxt && S.playback.playing && (pos > 20 || (pos > 3 && haveAll)) && !Player.preloaded.has(nxt.id)) {
    Player.preloaded.add(nxt.id);
    fetch(mediaUrl(nxt)).then((r) => r.arrayBuffer()).catch(() => Player.preloaded.delete(nxt.id));
  }
  if ('mediaSession' in navigator && s?.duration && navigator.mediaSession.setPositionState) {
    try { navigator.mediaSession.setPositionState({ duration: s.duration, position: clamp(pos, 0, s.duration), playbackRate: 1 }); } catch { /* ignore */ }
  }
  renderTune();
}, 250);

// -------------------------------------------------------------------- boot --
$('#leaveBtn').innerHTML = I.back;
$$('[data-ico]').forEach((el) => { el.innerHTML = I[el.dataset.ico] || ''; el.classList.add('ico'); });
$('#shareIco').innerHTML = I.share;
renderTheme();
applyVolume();
renderOffset();
renderRecent();

(function boot() {
  const params = new URLSearchParams(location.search);
  let hash = location.hash.replace(/^#\/?/, '');
  try { hash = decodeURIComponent(hash); } catch { /* keep it as typed */ }
  const fromHash = sanitizeCode(hash);
  const invite = sanitizeCode(params.get('room') || '');
  if (codeOk(fromHash) && S.name) { joinRoom(fromHash); return; }
  if (codeOk(invite) || codeOk(fromHash)) {
    $('#joinCode').value = codeOk(invite) ? invite : fromHash;
    history.replaceState(null, '', '/');
    if (!S.name) $('#nameInput').focus(); else $('#joinBtn').focus();
  } else if (!S.name) $('#nameInput').focus();
})();

// --------------------------------------------------------------- ripples --
// A circle of light spreads from wherever you touched. Purely visual, and it cleans
// up after itself so nothing is left in the page.
addEventListener('pointerdown', (e) => {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const t = e.target.closest?.('.btn, .act, .icon-btn, .chip, .tab, .row, .recent-main, .play-btn, .text-btn');
  if (!t) return;
  const r = t.getBoundingClientRect();
  const dot = document.createElement('span');
  dot.className = 'ripple';
  const size = Math.max(r.width, r.height) * 1.6;
  dot.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px`;
  t.appendChild(dot);
  dot.addEventListener('animationend', () => dot.remove(), { once: true });
  setTimeout(() => dot.remove(), 900);
}, { passive: true });

// The bar at the top gains an edge once there's content behind it.
$('#main').addEventListener('scroll', () => {
  $('#room').classList.toggle('scrolled', $('#main').scrollTop > 6);
}, { passive: true });

// ------------------------------------------------------------------ tilt --
// Panels lean towards your finger or pointer, so they feel like real objects
// sitting above the black. Purely visual: it only ever sets a transform.
(function tilt() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return; // phones: no work while scrolling
  const SEL = '.join-card, .now-card, .np-next, .recent-row';
  const MAX = 7; // degrees
  let el = null;
  const reset = () => { if (el) { el.style.transform = ''; el.classList.remove('tilting'); el = null; } };
  addEventListener('pointermove', (e) => {
    const t = e.target.closest?.(SEL);
    if (t !== el) reset();
    if (!t) return;
    el = t; el.classList.add('tilting');
    const r = t.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width - .5;
    const y = (e.clientY - r.top) / r.height - .5;
    el.style.transform = `perspective(900px) rotateY(${x * MAX * 2}deg) rotateX(${-y * MAX * 2}deg) translateZ(6px)`;
  }, { passive: true });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave', 'scroll']) addEventListener(ev, reset, { passive: true, capture: true });
})();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
