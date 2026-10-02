import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function waitForOutput(child, text) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${text}: ${output}`)), 5000);
    const onData = (chunk) => {
      output += chunk;
      if (!output.includes(text)) return;
      clearTimeout(timer);
      child.stdout.off('data', onData);
      resolve();
    };
    child.stdout.on('data', onData);
    child.once('exit', (code) => reject(new Error(`Server exited ${code}: ${output}`)));
  });
}

function stateReader(ws) {
  const states = [];
  const waiters = [];
  ws.on('message', (data) => {
    const message = JSON.parse(data);
    if (message.type !== 'state') return;
    const index = waiters.findIndex(({ predicate }) => predicate(message));
    if (index >= 0) {
      const waiter = waiters.splice(index, 1)[0];
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
    else states.push(message);
  });
  return (predicate) => {
    const index = states.findIndex(predicate);
    if (index >= 0) return Promise.resolve(states.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null };
      waiters.push(waiter);
      waiter.timer = setTimeout(() => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) waiters.splice(at, 1);
        reject(new Error('Timed out waiting for playback state'));
      }, 5000);
    });
  };
}

test('automatic song transitions do not add a fixed gap between tracks', async () => {
  const port = await freePort();
  const dataDir = path.join(tmpdir(), `letitsync-sync-${process.pid}-${Date.now()}`);
  const roomDir = path.join(dataDir, 'rooms', 'SYNC1');
  await mkdir(roomDir, { recursive: true });
  await writeFile(path.join(roomDir, 'room.json'), JSON.stringify({
    code: 'SYNC1',
    library: [
      { id: 'a', title: 'One', file: 'aaaaaaaaaaaa.mp3', duration: 0 },
      { id: 'b', title: 'Two', file: 'bbbbbbbbbbbb.mp3', duration: 0 },
    ],
    queue: [
      { qid: 'qa', songId: 'a', by: 'test' },
      { qid: 'qb', songId: 'b', by: 'test' },
    ],
    history: [], current: null,
    playback: { playing: false, startedAt: 0, pos: 0 },
  }));

  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ws;
  try {
    await waitForOutput(child, 'Songs and rooms are stored in');
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws?room=SYNC1&name=Tester&cid=test&sid=test&device=Test`);
    await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
    const nextState = stateReader(ws);
    await nextState((message) => message.current == null);

    ws.send(JSON.stringify({ type: 'cmd', action: 'play' }));
    const preparing = await nextState((message) => message.current?.songId === 'a' && message.playback.preparing);
    ws.send(JSON.stringify({ type: 'ready', generation: preparing.playback.generation }));
    const first = await nextState((message) => message.current?.songId === 'a' && message.playback.playing);
    ws.send(JSON.stringify({ type: 'cmd', action: 'ended', qid: first.current.qid }));
    const second = await nextState((message) => message.current?.songId === 'b');

    const lead = second.playback.startedAt - Date.now();
    assert.ok(Math.abs(lead) <= 200, `automatic transition added ${Math.round(lead)} ms of fixed delay`);
  } finally {
    if (ws?.readyState === WebSocket.OPEN) ws.close();
    child.kill();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('playback waits for current-generation readiness and versions major transitions', async () => {
  const port = await freePort();
  const dataDir = path.join(tmpdir(), `letitsync-ready-${process.pid}-${Date.now()}`);
  const roomDir = path.join(dataDir, 'rooms', 'READY1');
  await mkdir(roomDir, { recursive: true });
  await writeFile(path.join(roomDir, 'room.json'), JSON.stringify({
    code: 'READY1',
    library: [{ id: 'a', title: 'One', file: 'aaaaaaaaaaaa.mp3', duration: 60 }],
    queue: [{ qid: 'qa', songId: 'a', by: 'test' }],
    history: [], current: null,
    playback: { playing: false, startedAt: 0, pos: 0, generation: 0 },
  }));

  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ws;
  try {
    await waitForOutput(child, 'Songs and rooms are stored in');
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws?room=READY1&name=Tester&cid=test&sid=ready&device=Test`);
    await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
    const nextState = stateReader(ws);
    await nextState((message) => message.current == null);

    ws.send(JSON.stringify({ type: 'cmd', action: 'play' }));
    const preparing = await nextState((message) => message.current?.songId === 'a' && message.playback.preparing);
    assert.equal(preparing.playback.playing, false);
    assert.ok(preparing.playback.generation > 0);

    ws.send(JSON.stringify({ type: 'ready', generation: preparing.playback.generation - 1 }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    ws.send(JSON.stringify({ type: 'ready', generation: preparing.playback.generation }));
    const playing = await nextState((message) => message.playback.playing);
    assert.equal(playing.playback.generation, preparing.playback.generation);
    assert.ok(playing.playback.startedAt - Date.now() >= 400);

    ws.send(JSON.stringify({ type: 'cmd', action: 'pause' }));
    const paused = await nextState((message) => !message.playback.playing && !message.playback.preparing &&
      message.playback.generation > playing.playback.generation);
    assert.ok(paused.playback.generation > playing.playback.generation);
  } finally {
    if (ws?.readyState === WebSocket.OPEN) ws.close();
    child.kill();
    await rm(dataDir, { recursive: true, force: true });
  }
});
