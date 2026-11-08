import test from 'node:test';
import assert from 'node:assert/strict';
import { migratePreferences, readPreference, writePreference } from '../src/preferences.js';
test('branding migration preserves Bluetooth calibration, theme, volume and session', () => {
  const make = () => { const values = new Map<string, string>(); return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) } as unknown as Storage; };
  const local = make(), session = make(), old = ['blast', 'loop'].join('');
  const calibration = '{"preset":"custom","latencyMs":437}'; local.setItem(old + '-output', calibration);
  const savedSession = JSON.stringify({ code: 'TEST', token: 'A'.repeat(43), listenerId: '12345678-1234-4234-8234-123456789abc', name: 'Listener' });
  local.setItem(old + '-theme', 'light'); local.setItem(old + '-volume', '0.35'); session.setItem(old + '-session', savedSession);
  migratePreferences(local, session);
  assert.equal(local.getItem('letitsync-output'), calibration); assert.equal(local.getItem('letitsync-theme'), 'light');
  assert.equal(local.getItem('letitsync-volume'), '0.35'); assert.equal(session.getItem('letitsync-session'), savedSession);
  local.setItem(old + '-output', 'old'); migratePreferences(local, session); assert.equal(local.getItem('letitsync-output'), calibration);
});

test('malformed saved output/session data cannot inject NaN into sync or crash the room screen', () => {
  const data = new Map<string, string>([['letitsync-output', '{"preset":"wired","latencyMs":"oops"}'], ['letitsync-session', '[]'], ['letitsync-recent', '{}'], ['letitsync-volume', 'NaN']]);
  const storage = { getItem: (key: string) => data.get(key) || null } as Storage;
  assert.equal(readPreference('letitsync-output', null, storage), null);
  assert.equal(readPreference('letitsync-session', null, storage), null);
  assert.deepEqual(readPreference('letitsync-recent', [], storage), []);
  assert.equal(readPreference('letitsync-volume', .8, storage), .8);
});
test('blocked browser storage getters fall back instead of throwing before validation', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new DOMException('Blocked', 'SecurityError'); } });
    assert.equal(readPreference('letitsync-theme', 'dark'), 'dark');
    assert.doesNotThrow(() => migratePreferences());
    writePreference('letitsync-theme', 'light'); assert.equal(readPreference('letitsync-theme', 'dark'), 'light');
    writePreference('letitsync-theme', null); assert.equal(readPreference('letitsync-theme', 'dark'), 'dark');
  } finally { if (previous) Object.defineProperty(globalThis, 'localStorage', previous); else Reflect.deleteProperty(globalThis, 'localStorage'); }
});

test('a readable but unwritable store cannot override tab-local changes or restore a removed session', () => {
  const saved = new Map(['localStorage', 'sessionStorage'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const oldSession = JSON.stringify({ code: 'TEST', token: 'A'.repeat(43), listenerId: '12345678-1234-4234-8234-123456789abc', name: 'Listener' });
  const data = new Map([['letitsync-theme', 'dark'], ['letitsync-session', oldSession]]);
  const store = { getItem: (key: string) => data.get(key) ?? null, setItem() { throw new DOMException('Full', 'QuotaExceededError'); }, removeItem() { throw new DOMException('Blocked', 'SecurityError'); } };
  try {
    for (const key of saved.keys()) Object.defineProperty(globalThis, key, { configurable: true, value: store });
    writePreference('letitsync-theme', 'light'); assert.equal(readPreference('letitsync-theme', 'dark'), 'light');
    writePreference('letitsync-session', null); assert.equal(readPreference('letitsync-session', null), null);
  } finally {
    // Flush the per-tab overrides through a writable fixture before restoring globals.
    const writable = { ...store, removeItem: (key: string) => data.delete(key) };
    for (const key of saved.keys()) Object.defineProperty(globalThis, key, { configurable: true, value: writable });
    writePreference('letitsync-theme', null); writePreference('letitsync-session', null);
    for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
});
