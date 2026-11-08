import test from 'node:test';
import assert from 'node:assert/strict';
import { safeFilename, validateMessage, FixedWindowLimiter, requestAllowed, proxyTrust, configuredOrigin, validRange, invitationCode } from '../server/security.js';
import { validateAudioHeader, validateArtwork } from '../server/media-validation.js';

test('invitation codes validate raw input before normalization', () => {
  assert.equal(invitationCode(' abc12 '), 'ABC12'); assert.equal(invitationCode(undefined, true), '');
  for (const value of ['aßb', 'ＡＢＣ', 'abc\n', ' '.repeat(33) + 'abc', {}, null, ['ABC']]) assert.throws(() => invitationCode(value, true));
});

test('reject malformed messages before they touch room state', () => {
  for (const value of [null, [], {}, { type: 'device', active: 'true', latencyMs: -1 },
    { type: 'ping', sent: Infinity, id: 1 }, { type: 'ready', version: -1, trackId: 'x' },
    { type: 'action', action: 'seek', position: null, version: 1 },
    { type: 'action', action: 'shuffle', enabled: 'yes', version: 1 },
    JSON.parse('{"type":"get-state","__proto__":{}}')]) assert.throws(() => validateMessage(value));
  for (const value of [{ type: 'ping', id: 1, sent: 42, extra: { constructor: {} } },
    { type: 'report', driftMs: 0, state: 'synced', ready: true, nested: [] },
    { type: 'action', action: 'play', version: 1, position: {} }]) assert.throws(() => validateMessage(value));
  assert.equal(validateMessage({ type: 'ping', id: 1, sent: 42 }).type, 'ping');
  assert.equal(validateMessage({ type: 'device', active: true, latencyMs: 280 }).type, 'device');
});
test('storage object names cannot escape their directory or select arbitrary files', () => {
  for (const name of ['../.env', '/etc/passwd', 'C:\\secret', 'a/b.wav', 'file.svg', 'file.wav', 'a%2f.wav']) assert.throws(() => safeFilename(name));
  assert.equal(safeFilename('12345678-1234-4234-8234-123456789abc.wav'), '12345678-1234-4234-8234-123456789abc.wav');
});

test('readiness accepts measured RTT and rejects invalid or unbounded timing reports', () => {
  const ready = { type: 'ready', version: 1, trackId: '12345678-1234-4234-8234-123456789abc' };
  assert.equal(validateMessage(ready).type, 'ready');
  for (const rttMs of [0, 1.5, 2000]) assert.equal(validateMessage({ ...ready, rttMs }).type, 'ready');
  for (const rttMs of [-1, 2001, Infinity, NaN, '20', null]) assert.throws(() => validateMessage({ ...ready, rttMs }));
});

test('live listener reports validate ping, subscription and timeline version', () => {
  const report = { type: 'report', driftMs: 2, state: 'synced', ready: true, pingMs: 42.5, watchListeners: true, version: 4 };
  assert.equal(validateMessage(report).type, 'report');
  assert.equal(validateMessage({ ...report, pingMs: null, watchListeners: false }).type, 'report');
  for (const pingMs of [-1, 60_001, Infinity, '42', {}]) assert.throws(() => validateMessage({ ...report, pingMs }));
  for (const watchListeners of ['true', 1, null]) assert.throws(() => validateMessage({ ...report, watchListeners }));
  for (const version of [-1, 1.5, '4']) assert.throws(() => validateMessage({ ...report, version }));
  for (const autoDelayMs of [0, 80, 500]) assert.equal(validateMessage({ ...report, autoDelayMs }).type, 'report');
  for (const autoDelayMs of [-1, 501, NaN, Infinity, '80', null]) assert.throws(() => validateMessage({ ...report, autoDelayMs }));
  for (const latencyMs of [0, 700, 2000]) assert.equal(validateMessage({ ...report, latencyMs }).type, 'report');
  for (const latencyMs of [-1, 2001, NaN, Infinity, '700', null]) assert.throws(() => validateMessage({ ...report, latencyMs }));
});
test('origins and hosts are validated independently of forwarded headers', () => {
  const allowed = new Set(['https://music.example']);
  assert.equal(requestAllowed('music.example', 'https://music.example', allowed), true);
  assert.equal(requestAllowed('music.example', 'https://evil.example', allowed), false);
  assert.equal(requestAllowed('evil.example', 'https://evil.example', allowed), false);
  assert.equal(requestAllowed('music.example', 'null', allowed), false);
  assert.equal(requestAllowed('music.example', undefined, allowed), true);
});
test('rate limit maps stay bounded, reject floods and expire', () => {
  const limiter = new FixedWindowLimiter(2, 1000, 2);
  assert.equal(limiter.take('a', 0), true); assert.equal(limiter.take('a', 0), true);
  assert.equal(limiter.take('a', 0), false); assert.equal(limiter.take('b', 0), true);
  assert.equal(limiter.take('c', 0), false); assert.equal(limiter.take('c', 1001), true);
});
test('reverse proxy trust rejects universal ranges and hop counts', () => {
  const original = process.env.TRUST_PROXY;
  try {
    for (const value of ['true', '1', '0.0.0.0/0', '::/0', '127.0.0.1/8/extra']) { process.env.TRUST_PROXY = value; assert.throws(proxyTrust); }
    process.env.TRUST_PROXY = '127.0.0.1/32'; assert.deepEqual(proxyTrust(), ['127.0.0.1/32']);
  } finally { if (original === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = original; }
});
test('audio must match a supported extension, MIME and real container signature', () => {
  const wav = Buffer.alloc(44); wav.write('RIFF'); wav.write('WAVE', 8);
  assert.equal(validateAudioHeader(wav, '.wav', 'audio/wav'), 'audio/wav');
  assert.throws(() => validateAudioHeader(Buffer.from('<html>hello</html>'), '.mp3', 'audio/mpeg'));
  assert.throws(() => validateAudioHeader(wav, '.mp3', 'audio/mpeg'));
  assert.throws(() => validateAudioHeader(wav, '.wav', 'text/html'));
  assert.throws(() => validateAudioHeader(wav, '.exe', 'audio/wav'));
});
test('embedded artwork excludes SVG, spoofed images and excessive dimensions', () => {
  assert.equal(validateArtwork('image/png', Buffer.from('<svg>bad</svg>')), null);
  const png = Buffer.alloc(32); Buffer.from('89504e470d0a1a0a', 'hex').copy(png); png.write('IHDR', 12);
  png.writeUInt32BE(512, 16); png.writeUInt32BE(512, 20);
  assert.equal(validateArtwork('image/png', png)?.mime, 'image/png');
  png.writeUInt32BE(100_000, 16); assert.equal(validateArtwork('image/png', png), null);
});

test('production origin has one trusted configuration and never leaks invalid values', () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, APP_ORIGIN: process.env.APP_ORIGIN, PUBLIC_URL: process.env.PUBLIC_URL };
  try {
    Object.assign(process.env, { NODE_ENV: 'production', APP_ORIGIN: 'https://letitsync.example', PUBLIC_URL: '' });
    assert.equal(configuredOrigin(3456), 'https://letitsync.example');
    process.env.PUBLIC_URL = 'https://different.example'; assert.throws(() => configuredOrigin(3456), /same origin/);
    process.env.PUBLIC_URL = ''; process.env.APP_ORIGIN = 'private-invalid-value';
    assert.throws(() => configuredOrigin(3456), error => error instanceof Error && /APP_ORIGIN/.test(error.message) && !error.message.includes('private-invalid-value'));
  } finally { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
});
test('single audio ranges preserve seeking and reject invalid/abusive byte requests', () => {
  for (const range of ['bytes=0-43', 'bytes=44-', 'bytes=-20', 'bytes=0-999999']) assert.equal(validRange(range, 100), true, range);
  for (const range of ['bytes=100-', 'bytes=80-2', 'bytes=-0', 'bytes=0-1,2-3', 'items=0-1', 'bytes=NaN-', 'bytes=999999999999999999999-', 'bytes=--']) assert.equal(validRange(range, 100), false, range);
  assert.equal(validRange(undefined, 100), true);
});
