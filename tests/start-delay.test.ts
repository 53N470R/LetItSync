import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoStartDelay } from '../src/sync/start-delay.js';

test('automatic start delay learns real lag without following the correction back to zero', () => {
  const delay = new AutoStartDelay(); delay.begin(); let advance = 0;
  for (let i = 0; i < 20; i++) {
    advance += .005 * .1 * 1000;
    delay.sample(-80 + advance, 1.005, .1);
  }
  assert.equal(delay.delayMs, 80);
  for (let i = 0; i < 200; i++) delay.sample(0, 1, .1);
  assert.equal(delay.delayMs, 80, 'settling must preserve the measured startup compensation');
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

test('startup learning rejects isolated spikes, stalls and invalid samples', () => {
  const delay = new AutoStartDelay(); delay.begin();
  for (const drift of [-60, -60, -450, -60, -60]) delay.sample(drift, 1, .1);
  assert.equal(delay.delayMs, 60);
  delay.stop(); for (let i = 0; i < 10; i++) delay.sample(-300, 1, .1);
  assert.equal(delay.delayMs, 60, 'changing manual hardware calibration must stop startup learning');
  delay.begin(); delay.sample(-300, 1, 3);
  for (let i = 0; i < 10; i++) delay.sample(-300, 1, .1);
  assert.equal(delay.delayMs, 60, 'a suspended page cannot measure startup accurately');
  delay.begin();
  for (const drift of [NaN, Infinity, -Infinity, -2000]) delay.sample(drift, 1, .1);
  assert.equal(delay.delayMs, 60);
  delay.reset(); assert.equal(delay.delayMs, 0);
});
