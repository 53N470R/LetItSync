import test from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import type {RoomSnapshot} from '../shared/protocol.js';

test('progress follows native audio events and ending requests authority state without skipping the queue', async t => {
  class Output extends EventTarget {
    paused=false; ended=false; readyState=4; seeking=false; currentTime=12.5; playbackRate=1;
    volume=.8; muted=false; src='blob:a'; preload=''; preservesPitch=false;
    setAttribute(){} removeAttribute(){} load(){} async play(){this.paused=false;} pause(){this.paused=true;}
  }
  const saved=new Map<string,PropertyDescriptor|undefined>();
  for(const [key,value] of Object.entries({Audio:Output,document:Object.assign(new EventTarget(),{hidden:false}),window:new EventTarget(),navigator:{},localStorage:{getItem:()=>null,setItem(){}}})){
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{configurable:true,value});
  }
  let at=1000,recoveries=0,actions=0;t.mock.method(performance,'now',()=>at);
  const connection={session:{code:'TEST',token:'test'},connected:true,clock:{ready:true,rtt:0,offset:0,now:()=>at},
    send(){},device(){},onClock(){},recover(){recoveries++;},action(){actions++;}};
  const {PlaybackEngine}=await import('../src/sync/playback.js');const engine=new PlaybackEngine(connection as any);
  try{
    engine.enabled=true;engine.loader.currentId='a';engine.setLatency(100);
    const room:RoomSnapshot={code:'TEST',title:'Progress',tracks:[{id:'a',title:'A',artist:'',album:'',duration:120,bytes:1,mime:'audio/wav',artwork:null,uploadedBy:''}],
      listeners:[],queue:[],nextTrackId:null,shuffle:false,history:[],historyIndex:0,playedIds:[],serverTime:at,
      timeline:{version:1,trackId:'a',status:'playing',position:0,anchorTime:-10000,pauseAt:null}};
    (engine as any).room=room;engine.metrics.ready=true;
    at+=100;(engine as any).control();
    assert.ok(Math.abs(engine.metrics.position-12.4)<.001,'display the local audible playhead rather than the room prediction');
    const before=engine.metrics.position;engine.audio.currentTime+=.1;at+=100;
    engine.audio.dispatchEvent(new Event('timeupdate'));
    assert.ok(engine.metrics.position>before+.09,'native timeupdate must refresh progress without a local timer');
    const output=engine.audio as unknown as Output;output.ended=true;output.paused=true;at+=100;
    engine.audio.dispatchEvent(new Event('ended'));
    assert.equal(recoveries,1);assert.equal(actions,0,'only the authority advances the queue');
    assert.equal(engine.metrics.driftMs,null);assert.equal(engine.metrics.ready,false);
  }finally{
    engine.dispose();for(const [key,value] of saved){if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);}
  }
});
