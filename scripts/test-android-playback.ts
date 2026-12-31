import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { indexMp3, AudioPreloadCache } from '../src/lib/androidPlayback.ts'
import { PlayerController, debugReport } from '../src/lib/playerController.ts'
// Requires Node 24+ and ffmpeg. Uses generated test tones only, never catalogue audio.
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'giga-audio-test-'))
let files: Buffer[]
try {
  const a = path.join(fixtureDir, 'a.mp3'), b = path.join(fixtureDir, 'b.mp3')
  execFileSync('ffmpeg', ['-hide_banner','-loglevel','error','-f','lavfi','-i','sine=frequency=440:duration=65','-ar','44100','-ac','2','-b:a','192k',a])
  execFileSync('ffmpeg', ['-hide_banner','-loglevel','error','-f','lavfi','-i','sine=frequency=600:duration=70','-ar','44100','-ac','2','-q:a','2',b])
  files = [fs.readFileSync(a),fs.readFileSync(b)]
} finally { fs.rmSync(fixtureDir,{recursive:true,force:true}) }
const tracks = files.map(b=>indexMp3(Uint8Array.from(b).buffer))
assert(Math.abs(tracks[0].duration-65)<.15)
assert(Math.abs(tracks[1].duration-70)<.15)
assert(tracks.every(t=>t.chunks.every(c=>c.seconds<=8.04)))
const song = (i:number) => ({id:String(i),title:'Song '+i,artist_name:'Test',audio_storage_path:i+'.mp3',duration_seconds:i===0?65:70}) as any
const songs=[song(0),song(1)]
const documentMock=new EventTarget() as any;documentMock.visibilityState='visible'
const windowMock=new EventTarget()
Object.defineProperty(globalThis,'document',{value:documentMock,configurable:true})
Object.defineProperty(globalThis,'window',{value:windowMock,configurable:true})
let mediaHandlers=new Map<string,any>(), meta:any
const mediaSession={setActionHandler:(a:string,f:any)=>mediaHandlers.set(a,f), setPositionState:()=>{}, playbackState:'none',set metadata(m:any){meta=m},get metadata(){return meta}}
Object.defineProperty(globalThis,'navigator',{value:{userAgent:'Android',mediaSession},configurable:true})
Object.defineProperty(globalThis,'location',{value:{search:'?debug=1',origin:'https://gigamusic.org'},configurable:true})
Object.defineProperty(globalThis,'MediaMetadata',{value:class {constructor(data:any){Object.assign(this,data)}},configurable:true})
const storage=new Map<string,string>();Object.defineProperty(globalThis,'localStorage',{value:{getItem:(k:string)=>storage.get(k)||null,setItem:(k:string,v:string)=>storage.set(k,v),removeItem:(k:string)=>storage.delete(k)},configurable:true})
let network=0,failNext=false
globalThis.fetch=async (u:any)=>{network++; if(failNext){failNext=false;throw new TypeError('Network error')}return new Response(files[+String(u).match(/(\d)\.mp3/)![1]],{headers:{'content-type':'audio/mpeg'}})}
class FakeBuffer extends EventTarget {
 start=0;end=0;mode='segments';quota=false;pruned=0
 get buffered(){return {length:this.end>this.start?1:0,start:()=>this.start,end:()=>this.end}}
 appendBuffer(bytes:Uint8Array){if(this.quota){this.quota=false;throw new DOMException('quota','QuotaExceededError')} const chunk=tracks.flatMap(t=>t.chunks).find(c=>c.length===bytes.byteLength);assert(chunk);this.end+=chunk.seconds;queueMicrotask(()=>this.dispatchEvent(new Event('updateend')))}
 remove(_:number,end:number){if(end>=this.end){this.end=_}else this.start=end;this.pruned++;queueMicrotask(()=>this.dispatchEvent(new Event('updateend')))}
}
const sources=new Map<string,any>();let serial=0
class FakeSource extends EventTarget {readyState='closed';sb=new FakeBuffer();duration=Infinity;static isTypeSupported(){return true} addSourceBuffer(){return this.sb} endOfStream(){this.readyState='ended'}}
Object.defineProperty(globalThis,'MediaSource',{value:FakeSource,configurable:true})
URL.createObjectURL=((obj:any)=>{const url='blob:test'+(++serial);sources.set(url,obj);return url}) as any
URL.revokeObjectURL=(()=>{}) as any
class FakeAudio extends EventTarget {
 _src='';source:any;paused=true;ended=false;error=null;readyState=4;networkState=1;volume=.7;muted=false;playbackRate=1;currentTime=0;duration=65;srcChanges=0;plays=0;loads=0
 get src(){return this._src}
 set src(v:string){this._src=v;this.srcChanges++;this.currentTime=0;this.ended=false;this.source=sources.get(v);if(this.source instanceof FakeSource)queueMicrotask(()=>{this.source.readyState='open';this.source.dispatchEvent(new Event('sourceopen'))})}
 get buffered(){return this.source instanceof FakeSource?this.source.sb.buffered:{length:1,start:()=>0,end:()=>65}}
 async play(){this.plays++;this.paused=false;queueMicrotask(()=>this.dispatchEvent(new Event('playing')))}
 pause(){this.paused=true;this.dispatchEvent(new Event('pause'))}
 load(){this.loads++}
}
const tick=()=>new Promise(r=>setTimeout(r,5))
const audio=new FakeAudio();let state:any
const c=new PlayerController({audio:audio as any,url:s=>s.audio_storage_path,notify:s=>state=s,count:async()=>{}})
c.setPlaylist(songs);c.toggle(songs[0]);await tick();await tick()
assert.equal(audio.srcChanges,1);assert.equal(audio.plays,1);assert.equal(audio.loads,0);assert.equal(meta.title,'Song 0')
assert(audio.buffered.end(0)>=48)
documentMock.visibilityState='hidden'
for(const e of ['visibilitychange','freeze','resume'])documentMock.dispatchEvent(new Event(e))
windowMock.dispatchEvent(new Event('pagehide'));windowMock.dispatchEvent(new Event('blur'))
assert.equal(audio.srcChanges,1);assert.equal(audio.plays,1);assert(!audio.paused)
for(let t=5;t<=215;t+=5){audio.currentTime=t;audio.dispatchEvent(new Event('timeupdate'));await tick();assert(audio.buffered.end(0)>=t)}
assert.equal(audio.srcChanges,1);assert.equal(audio.plays,1);assert(audio.source.sb.pruned>0);assert.equal(state.currentSong.id,'1');assert.equal(meta.title,'Song 1')
assert(Math.abs(state.currentTime-15)<.5)
assert(debugReport().includes('natural song boundary crossed'))
assert(debugReport().includes('audioContextState'))
assert(debugReport().includes('preload complete'))
mediaHandlers.get('pause')();assert(audio.paused)
mediaHandlers.get('play')();await tick();assert(!audio.paused)
c.dispose()
const aStop=new FakeAudio();let stopState:any
const cStop=new PlayerController({audio:aStop as any,url:s=>s.audio_storage_path,notify:s=>stopState=s,count:async()=>{}})
cStop.setPlaylist(songs);cStop.toggle(songs[0]);await tick();await tick()
for(let t=5;t<=40;t+=5){aStop.currentTime=t;aStop.dispatchEvent(new Event('timeupdate'));await tick()}
assert(aStop.buffered.end(0)>65)
cStop.setAutoplay(false);await tick()
assert.equal(aStop.source.readyState,'ended')
assert(Math.abs(aStop.buffered.end(0)-65)<.15)
aStop.currentTime=aStop.buffered.end(0);aStop.ended=true;aStop.paused=true
aStop.dispatchEvent(new Event('ended'))
assert.equal(aStop.srcChanges,1);assert.equal(stopState.playingId,null)
cStop.dispose()
const aSeek=new FakeAudio();let seekState:any
const cSeek=new PlayerController({audio:aSeek as any,url:s=>s.audio_storage_path,notify:s=>seekState=s,count:async()=>{}})
cSeek.setPlaylist(songs);cSeek.toggle(songs[0]);await tick();await tick()
cSeek.seek(20);await tick();assert.equal(aSeek.srcChanges,1);assert(Math.abs(aSeek.currentTime-20)<.01)
cSeek.seek(60);await tick();await tick();assert.equal(aSeek.srcChanges,2)
aSeek.dispatchEvent(new Event('timeupdate'));assert(Math.abs(seekState.currentTime-60)<.15)
cSeek.dispose()
Object.defineProperty(globalThis,'location',{value:{search:'?debug=1&audioMode=blob',origin:'https://gigamusic.org'},configurable:true})
const a2=new FakeAudio();const c2=new PlayerController({audio:a2 as any,url:s=>s.audio_storage_path,notify:()=>{},count:async()=>{}})
c2.setPlaylist(songs);c2.toggle(songs[0]);await tick();await tick()
a2.currentTime=65;a2.ended=true;a2.paused=true;let before=a2.plays;const fetchBefore=network
a2.dispatchEvent(new Event('ended'))
assert(a2.src.startsWith('blob:'));assert.equal(a2.plays,before+1);assert.equal(network,fetchBefore)
assert.equal(a2.srcChanges,2)
c2.dispose()
Object.defineProperty(globalThis,'navigator',{value:{userAgent:'iPhone',mediaSession},configurable:true})
const a3=new FakeAudio();const c3=new PlayerController({audio:a3 as any,url:s=>s.audio_storage_path,notify:()=>{},count:async()=>{}})
c3.setPlaylist(songs);const iphoneFetch=network;c3.toggle(songs[0]);await tick();assert.equal(a3.src,'0.mp3');assert.equal(a3.loads,1);assert.equal(network,iphoneFetch)
a3.ended=true;a3.paused=true;a3.dispatchEvent(new Event('ended'));assert.equal(a3.src,'1.mp3')
c3.dispose()
const cache=new AudioPreloadCache(s=>s.audio_storage_path,()=>{})
failNext=true;await assert.rejects(cache.get(songs[0]));assert.equal(cache.blob(songs[0]),null);cache.clear()
console.log('PASS CBR/VBR frame parser, rolling A/B/A/B transition simulation, single element source and play count, lifecycle observational, metadata, Android immediate cached-blob fallback, iPhone native URL, preload failure')
