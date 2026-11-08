import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoStartDelay } from '../src/sync/start-delay.js';

test('automatic start delay learns real lag without following the correction back to zero', () => {
  const delay = new AutoStartDelay(); delay.begin(); let advance = 0;
  for (let i = 0; i < 160; i++) {
    advance += .005 * .1 * 1000;
    delay.sample(-80 + advance, 1.005, .1);
  }
  assert.equal(delay.delayMs, 80);
  for (let i = 0; i < 200; i++) delay.sample(0, 1, .1);
  assert.equal(delay.delayMs, 80, 'settling must preserve the measured startup compensation');
});

test('compensation keeps responding to every 100ms sample after thirty seconds', () => {
  const delay = new AutoStartDelay(); delay.begin();
  for (let i = 0; i < 300; i++) delay.sample(-80, 1, .1);
  assert.equal(delay.delayMs, 80);
  for (let i = 0; i < 3; i++) delay.sample(-120, 1, .1);
  assert.equal(delay.delayMs, 120, 'a new persistent delay must not wait for another song');
  for (let i = 0; i < 3; i++) delay.sample(-40, 1, .1);
  assert.equal(delay.delayMs, 40, 'compensation must also decrease during the same song');
});

test('two consistent readings update compensation in 200ms without accepting a single spike', () => {
  const delay = new AutoStartDelay(); delay.begin();
  delay.sample(-80, 1, .1); delay.sample(-81, 1, .1);
  assert.ok(delay.delayMs >= 80 && delay.delayMs <= 81);
  delay.sample(-400, 1, .1);
  assert.ok(delay.delayMs >= 80 && delay.delayMs <= 81, 'one outlier must not change compensation');
  delay.sample(-140, 1, .1); delay.sample(-141, 1, .1);
  assert.ok(delay.delayMs >= 140 && delay.delayMs <= 141, 'a consistent new delay must take effect after two samples');
});

test('a one-time lag cannot carry an unconfirmed large lead into the next song', () => {
  const delay = new AutoStartDelay(); delay.begin();
  delay.sample(-160, 1, .1); delay.sample(-160, 1, .1);
  assert.equal(delay.delayMs, 160, 'live compensation must still respond quickly');
  assert.equal(delay.nextStartMs(), 80, 'reserve headroom for an unconfirmed startup change');
  delay.begin(delay.nextStartMs());
  delay.sample(60, 1, .1); delay.sample(60, 1, .1);
  assert.equal(delay.delayMs, 20, 'learn from the lead actually applied to the next song');
  assert.equal(delay.nextStartMs(), 20);
});

test('hardware calibration rebases continuous feedback without double-counting the delay', () => {
  const delay = new AutoStartDelay(); delay.begin();
  for (let i = 0; i < 10; i++) delay.sample(-80, 1, .1);
  delay.calibrate(50);
  for (let i = 0; i < 10; i++) delay.sample(-130, 1, .1);
  assert.equal(delay.delayMs, 80, 'a 50ms manual hardware change must not become another 50ms automatic change');
  for (let i = 0; i < 3; i++) delay.sample(-150, 1, .1);
  assert.equal(delay.delayMs, 100, 'learning must remain active after calibration');
});

test('subsequent starts learn extra lag or remove excessive compensation', () => {
  const delay = new AutoStartDelay(); delay.begin();
  for (let i = 0; i < 5; i++) delay.sample(-80, 1, .1);
  delay.begin();
  for (let i = 0; i < 5; i++) delay.sample(-40, 1, .1);
  assert.equal(delay.delayMs, 120);
  delay.begin();
  for (let i = 0; i < 5; i++) delay.sample(100, 1, .1);
  assert.equal(delay.delayMs, 20);
});

test('changing browser hardware estimates every 100ms does not starve compensation learning', () => {
  const delay = new AutoStartDelay(); delay.begin(); let hardwareChange = 0;
  for (let tick = 0; tick < 10; tick++) {
    const change = tick % 2 ? -4 : 4;
    hardwareChange += change; delay.calibrate(change);
    delay.sample(-80 - hardwareChange, 1, .1);
  }
  assert.equal(delay.delayMs, 80);
});

test('an unmeasurable interruption cannot inflate the next-start compensation', () => {
  const delay = new AutoStartDelay(); delay.begin();
  for (let i = 0; i < 5; i++) delay.sample(-80, 1, .1);
  for (let i = 0; i < 50; i++) delay.sample(-2000, 1.005, .1);
  for (let i = 0; i < 5; i++) delay.sample(0, 1, .1);
  assert.equal(delay.delayMs, 80, 'resume from fresh measurements without importing stale phase recovery');
});

test('startup learning rejects isolated spikes, stalls and invalid samples', () => {
  const delay = new AutoStartDelay(); delay.begin();
  for (const drift of [-60, -60, -450, -60, -60]) delay.sample(drift, 1, .1);
  assert.equal(delay.delayMs, 60);
  delay.stop(); for (let i = 0; i < 10; i++) delay.sample(-300, 1, .1);
  assert.equal(delay.delayMs, 60, 'pausing or preparing must stop learning');
  delay.begin(); delay.sample(-300, 1, 3);
  assert.equal(delay.delayMs, 60, 'do not learn from a delayed callback');
  for (let i = 0; i < 3; i++) delay.sample(0, 1, .1);
  assert.equal(delay.delayMs, 60, 'a suspended page cannot measure startup accurately');
  for (let i = 0; i < 3; i++) delay.sample(-20, 1, .1);
  assert.equal(delay.delayMs, 80, 'fresh samples must resume learning without a new track');
  delay.begin();
  for (const drift of [NaN, Infinity, -Infinity, -2000]) delay.sample(drift, 1, .1);
  assert.equal(delay.delayMs, 80);
  delay.reset(); assert.equal(delay.delayMs, 0);
});
