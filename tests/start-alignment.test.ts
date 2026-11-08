import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { once } from 'node:events';
import { audiblePosition, roomPosition, type RoomSnapshot } from '../shared/protocol.js';

for (const seekDelay of [80, 350]) test(`late Next commit aligns before playback despite a ${seekDelay}ms seek`, { timeout: 5000 }, async () => {
  class AudioOutput extends EventTarget {
    paused = true; readyState = 4; seeking = false; muted = false; volume = .8; src = 'blob:b';
    playbackRate = 1; preservesPitch = false; preload = ''; seeks = 0; pauses = 0; starts = 0; liveSeeks = 0;
    private position = 0; private changed = performance.now();
    get currentTime() { return this.position + (this.paused ? 0 : (performance.now() - this.changed) / 1000 * this.playbackRate); }
    set currentTime(value: number) {
      if (!this.paused) this.liveSeeks++;
      this.position = value; this.changed = performance.now(); this.seeks++; this.seeking = true; this.readyState = 2;
      setTimeout(() => { this.seeking = false; this.readyState = 4; this.dispatchEvent(new Event('seeked')); }, seekDelay);
    }
    setAttribute() {} removeAttribute() {} load() {}
    async play() { this.changed = performance.now(); this.paused = false; this.starts++; this.dispatchEvent(new Event('playing')); }
    pause() { this.position = this.currentTime; this.changed = performance.now(); this.paused = true; this.pauses++; }
  }
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ Audio: AudioOutput,
    document: Object.assign(new EventTarget(), {hidden:false}), window: new EventTarget(), navigator: {},
    localStorage: {getItem:()=>null,setItem(){}} })) {
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    Object.defineProperty(globalThis,key,{configurable:true,value});
  }
  const { PlaybackEngine } = await import('../src/sync/playback.js');
  const connection = {session:{code:'TEST',token:'test'},connected:true,
    clock:{ready:true,rtt:60,offset:0,now:()=>performance.now(),localTime:(time:number)=>time},
    send(){},device(){},recover(){},action(){},onClock(){}};
  const engine = new PlaybackEngine(connection as any);
  try {
    engine.enabled = true; engine.loader.currentId = 'b'; engine.setLatency(80);
    const room: RoomSnapshot = {code:'TEST',title:'Next',tracks:[{id:'b',title:'B',artist:'',album:'',bytes:1,duration:120,mime:'audio/wav',artwork:null,uploadedBy:''}],
      listeners:[],shuffle:false,history:['a','b'],historyIndex:1,playedIds:['a','b'],queue:[],nextTrackId:null,serverTime:performance.now(),
      timeline:{version:2,trackId:'b',status:'preparing',position:0,anchorTime:0,pauseAt:null}};
    await engine.apply(room);
    room.timeline = {...room.timeline,status:'playing',anchorTime:performance.now()-1000};
    const playing = once(engine.audio,'playing');
    await engine.apply(room); await playing;
    const driftMs = (audiblePosition(engine.audio.currentTime,engine.latencyMs)-roomPosition(room.timeline,performance.now()))*1000;
    console.log(`First audible estimate after ${seekDelay}ms seek: ${driftMs.toFixed(2)}ms`);
    assert.ok(Math.abs(driftMs)<20,`started ${driftMs.toFixed(1)}ms out of sync`);
    const audio = engine.audio as unknown as AudioOutput, before = {seeks:audio.seeks,pauses:audio.pauses};
    await new Promise(resolve=>setTimeout(resolve,250));
    assert.equal(audio.seeks,before.seeks); assert.equal(audio.pauses,before.pauses);
    assert.equal(audio.liveSeeks,0,'all retargeting must finish before playback');
    assert.equal(audio.starts,1,'catch-up must not restart the song');
  } finally {
    engine.dispose();
    for (const [key,value] of saved) {
      if (value) Object.defineProperty(globalThis,key,value); else Reflect.deleteProperty(globalThis,key);
    }
  }
});
