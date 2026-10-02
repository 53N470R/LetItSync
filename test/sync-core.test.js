import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const sandbox = {};
runInNewContext(readFileSync(new URL('../public/sync/core.js', import.meta.url), 'utf8'), sandbox);
const { ClockEstimator, PhaseController, SYNC, SyncStateMachine, acceptPlaybackUpdate,
  outputLeadMs, scheduledAudioTime, shouldHardResync, timelinePosition } = sandbox.SyncCore;

test('synchronization state machine permits the playback lifecycle and rejects invalid states', () => {
  const state = new SyncStateMachine();
  for (const next of ['LOADING', 'BUFFERING', 'READY', 'WAITING_FOR_START', 'ACQUIRING_LOCK', 'LOCKED', 'RECOVERING', 'ACQUIRING_LOCK']) {
    assert.equal(state.transition(next), true, next);
  }
  assert.equal(state.transition('NOT_A_STATE'), false);
  assert.equal(state.state, 'ACQUIRING_LOCK');
});

test('clock estimator rejects slow asymmetric samples and slews later changes', () => {
  const clock = new ClockEstimator();
  for (let i = 0; i < 12; i++) {
    const t0 = 1000 + i * 2000;
    const slow = i % 4 === 0;
    const outbound = slow ? 250 : 10;
    const inbound = slow ? 450 : 12;
    const processing = 2;
    const trueOffset = 125;
    clock.sample(t0, t0 + outbound + trueOffset, t0 + outbound + trueOffset + processing,
      t0 + outbound + processing + inbound, 100000 + i * 2000);
  }
  assert.equal(clock.ready, true);
  assert.ok(Math.abs(clock.offset - 124) < 2, `offset ${clock.offset}`);

  const before = clock.offset;
  const t0 = 26000;
  clock.sample(t0, t0 + 10 + 165, t0 + 12 + 165, t0 + 24, 126000);
  assert.ok(Math.abs(clock.offset - before) <= 2.01, `clock stepped ${clock.offset - before} ms`);
});

test('clock samples are discarded after a phone sleep', () => {
  const clock = new ClockEstimator();
  for (let i = 0; i < 4; i++) {
    const t0 = i * 100;
    clock.sample(t0, t0 + 25, t0 + 26, t0 + 20, 1000 + i * 100);
  }
  assert.equal(clock.ready, true);
  clock.sample(400, 425, 426, 420, 20000);
  assert.equal(clock.ready, false);
  assert.equal(clock.samples.length, 1);
});

test('audible target uses reported output latency without adding an unrelated audio graph delay', () => {
  assert.equal(outputLeadMs({ outputLatency: 0.5, baseLatency: 0.01 }), 500);
  assert.equal(outputLeadMs({ outputLatency: 0.02, baseLatency: 0.01 }), 20);
  assert.equal(outputLeadMs({ baseLatency: 0.01 }), null);
  assert.equal(outputLeadMs({ outputLatency: Number.NaN, baseLatency: 0.01 }), null);
  assert.equal(timelinePosition({ playing: true, startedAt: 1000, pos: 0 }, 2000, 500), 1.5);
});

test('future shared starts remain negative so clients wait instead of playing immediately', () => {
  const playback = { playing: true, startedAt: 2500, pos: 0 };
  assert.equal(timelinePosition(playback, 1000, 50), -1.45);
});

test('stale playback generations cannot overwrite the current timeline', () => {
  assert.equal(acceptPlaybackUpdate({ generation: 4 }, { generation: 3 }, 'same', 'same'), false);
  assert.equal(acceptPlaybackUpdate({ generation: 4 }, { generation: 4 }, 'same', 'same'), true);
  assert.equal(acceptPlaybackUpdate({ generation: 4 }, { generation: 1 }, 'old', 'new'), false);
});

test('audio gate schedules the acoustic edge on the audio clock', () => {
  assert.equal(scheduledAudioTime(20, 5500, 5000), 20.5);
  assert.equal(scheduledAudioTime(20, 4800, 5000), 20);
});

function simulate(initialError, { seconds = 60, drift = 0, jitter = () => 0, startupSeconds = 0 } = {}) {
  const controller = new PhaseController();
  let error = initialError;
  let previousRate = 1;
  let hardResyncs = 0;
  let maxRateDelta = 0;
  let maxRateStep = 0;
  let lastOutsideLockAt = 0;
  for (let i = 0; i < seconds * 2; i++) {
    const at = i * SYNC.intervalMs;
    const result = controller.update(error + jitter(i), at, {
      startup: at < startupSeconds * 1000,
      buffered: 3,
    });
    maxRateDelta = Math.max(maxRateDelta, Math.abs(result.rate - 1));
    maxRateStep = Math.max(maxRateStep, Math.abs(result.rate - previousRate));
    previousRate = result.rate;
    if (result.hardResync) {
      hardResyncs++;
      error = 0;
      controller.reset(at);
    } else {
      error += (result.rate - 1 + drift) * SYNC.intervalMs / 1000;
    }
    if (Math.abs(error) >= 0.015) lastOutsideLockAt = at + SYNC.intervalMs;
  }
  return { controller, error, hardResyncs, maxRateDelta, maxRateStep,
    settledAtSeconds: lastOutsideLockAt / 1000 };
}

test('closed loop removes useful phase errors promptly without seeking', () => {
  for (const [initialError, deadline] of [[0.04, 8], [-0.04, 8], [0.075, 12], [-0.075, 12], [0.3, 35], [-0.3, 35]]) {
    const result = simulate(initialError, { seconds: 60 });
    assert.equal(result.hardResyncs, 0, `${initialError} caused a seek`);
    assert.ok(result.settledAtSeconds <= deadline,
      `${initialError} took ${result.settledAtSeconds}s to remain inside 15 ms`);
    assert.ok(result.maxRateDelta <= SYNC.maxRateDelta + 1e-12);
    assert.ok(result.maxRateStep <= SYNC.maxRateSlewPerSecond * SYNC.intervalMs / 1000 + 1e-12);
  }
});

test('normal drift converges smoothly without steady-state seeks', () => {
  for (const initialError of [0.075, -0.075, 0.3, -0.3]) {
    const result = simulate(initialError, { seconds: 120 });
    assert.equal(result.hardResyncs, 0, `${initialError} caused a seek`);
    assert.ok(Math.abs(result.error) < 0.02, `${initialError} ended at ${result.error}`);
    assert.ok(result.maxRateDelta <= SYNC.maxRateDelta + 1e-12);
    assert.ok(result.maxRateStep <= SYNC.maxRateSlewPerSecond * SYNC.intervalMs / 1000 + 1e-12);
  }
});

test('positive and negative oscillator drift stay locked without seeks', () => {
  for (const drift of [0.001, -0.001]) {
    const result = simulate(0, { seconds: 180, drift });
    assert.equal(result.hardResyncs, 0, `${drift} drift caused a seek`);
    assert.ok(Math.abs(result.error) < 0.02, `${drift} drift ended at ${result.error}`);
    assert.ok(result.maxRateDelta <= SYNC.maxRateDelta + 1e-12);
  }
});

test('network-style jitter stays in the deadband without audible rate hunting', () => {
  const pattern = [0.004, -0.006, 0.008, -0.003, 0.005];
  const result = simulate(0, { seconds: 60, jitter: (i) => pattern[i % pattern.length] });
  assert.equal(result.hardResyncs, 0);
  assert.ok(result.maxRateDelta < 0.001);
});

test('startup can resync quickly but a sustained steady-state stall requests only one recovery', () => {
  const startup = simulate(-0.6, { seconds: 4, startupSeconds: 2 });
  assert.equal(startup.hardResyncs, 1);

  const controller = new PhaseController();
  let recoveries = 0;
  for (let i = 0; i < 30; i++) {
    const error = i < 8 ? 0.005 : -0.6;
    if (controller.update(error, i * SYNC.intervalMs, { startup: false, buffered: 3 }).hardResync) recoveries++;
  }
  assert.equal(recoveries, 1);
});

test('startup calibration can request one buffered recovery for the current song', () => {
  assert.equal(shouldHardResync(0.3, { startup: true, buffered: 3 }), true);
  assert.equal(shouldHardResync(0.3, { startup: false, buffered: 3 }), false);
  assert.equal(shouldHardResync(0.3, { startup: true, buffered: 0.5 }), false);
  assert.equal(shouldHardResync(0.03, { startup: true, buffered: 3 }), false);
});

test('a reported Bluetooth delay aligns audible time rather than only media time', () => {
  const room = { playing: true, startedAt: 1000, pos: 0 };
  const serverNow = 5000;
  const wiredLead = outputLeadMs({ outputLatency: 0.02, baseLatency: 0.01 });
  const bluetoothLead = outputLeadMs({ outputLatency: 0.5, baseLatency: 0.01 });
  const wiredMedia = timelinePosition(room, serverNow, wiredLead);
  const bluetoothMedia = timelinePosition(room, serverNow, bluetoothLead);
  assert.ok(Math.abs((wiredMedia - wiredLead / 1000) - 4) < 1e-12);
  assert.ok(Math.abs((bluetoothMedia - bluetoothLead / 1000) - 4) < 1e-12);
});
