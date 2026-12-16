import {createPlaybackBuffer} from './playback-buffer.mjs';

// Coalesce repeated toolbar taps without issuing a Range request for each tap.
export function createSeekQueue({position,duration,apply,schedule=setTimeout,cancel=clearTimeout}){
 let target=null,timer;
 const to=value=>{const length=duration();if(!Number.isFinite(value)||!Number.isFinite(length)||length<=0)return;target=Math.min(Math.max(0,length-.05),Math.max(0,value));cancel(timer);timer=schedule(()=>{const next=target;target=null;timer=undefined;apply(next);},250);return target;};
 return {
  by(seconds){const base=target??position();if(!Number.isFinite(base)||!Number.isFinite(seconds))return;return to(base+seconds);},
  to,
  target:()=>target,
  clear(){cancel(timer);timer=undefined;target=null;}
 };
}

const RECOVERY_WINDOW=45000,STALL_TIMEOUT=20000;

export function createVideoTransport({element,source,duration,getDuration=()=>duration,onWaiting,onError,onBlocked,revalidate,fetcher=fetch,schedule=setTimeout,cancel=clearTimeout,now=Date.now}){
 let disposed=false,failed=false,recovering=false,reloading=false,timer,stallTimer,probe,attempts=0,started=null,target=null,lastPosition=element.currentTime||0,lastDuration=element.duration,wasPlaying=!element.paused,restorePlaying=false,lastSeek=0;
 let awaitingPlay=false,playAttempt=0,decodeFailed=false;
 const buffer=createPlaybackBuffer({element,schedule,cancel,now,
  onHold(){playAttempt++;awaitingPlay=false;wasPlaying=true;clearStall();onWaiting(true);},
  onResume(){
   if(disposed||failed||recovering||!element.src)return;
   void requestPlay().catch(error=>{if(!disposed&&error.name==='NotAllowedError')onBlocked?.();});
  },
  onPause(){target=null;reloading=false;pause();}
 });
 function clearStall(){cancel(stallTimer);stallTimer=undefined;}
 function waiting(){
  if(disposed||failed||(target===null&&element.paused&&!restorePlaying&&!awaitingPlay))return;
  onWaiting(true);
  if(recovering||stallTimer!==undefined)return;
  // Browsers can leave a Range request stalled without dispatching an error.
  const delay=started===null?STALL_TIMEOUT:Math.max(0,Math.min(STALL_TIMEOUT,RECOVERY_WINDOW-(now()-started)));
  stallTimer=schedule(()=>{stallTimer=undefined;void error();},delay);
 }
 const reachedTarget=()=>target===null||Math.abs(element.currentTime-target)<.25;
 const queue=createSeekQueue({position:()=>target??(Number.isFinite(element.currentTime)?element.currentTime:lastPosition),duration:()=>Number.isFinite(element.duration)?element.duration:Number.isFinite(lastDuration)?lastDuration:getDuration(),apply:next=>{
  lastSeek=now();target=next;lastPosition=next;clearStall();
  buffer.seek();
  if(!recovering&&element.readyState>0){
   if(!element.seeking&&Math.abs(element.currentTime-next)<.05&&element.readyState>=2){target=null;canPlay();return;}
   element.currentTime=next;
  }
  buffer.resume();
  waiting();
 },schedule,cancel});
 const fail=message=>{
  buffer.clear();
  failed=true;recovering=false;reloading=false;playAttempt++;awaitingPlay=false;
  clearStall();
  if(element.src){element.removeAttribute('src');element.load();}
  onWaiting(false);onError(message);
 };
 const retry=(delay,exhausted='The connection could not recover. Check your connection and try again.')=>{
  if(disposed)return;
  const remaining=RECOVERY_WINDOW-(now()-started);
  if(++attempts>6||remaining<=0){fail(exhausted);return;}
  timer=schedule(()=>{
   if(disposed)return;
   if(now()-started>=RECOVERY_WINDOW){fail('The connection could not recover. Check your connection and try again.');return;}
   recovering=false;reloading=true;element.src=source;element.load();
   // Waiting for canplay before play() can deadlock on mobile browsers.
   // metadata() restores the target on this same element before playback.
   if(restorePlaying){
    restorePlaying=false;
    void requestPlay().catch(error=>{if(!disposed&&error.name==='NotAllowedError')onBlocked?.();});
   }else waiting();
  },Math.min(remaining,Math.max(delay,Math.min(4000,500*2**(attempts-1)))));
 };
 async function error(){
  if(disposed||failed||recovering)return;
  buffer.clear();
  buffer.underflow();
  clearStall();
  if(started!==null&&now()-started>=RECOVERY_WINDOW){fail('The connection could not recover. Check your connection and try again.');return;}
  recovering=true;if(started===null)started=now();
  playAttempt++;awaitingPlay=false;
  const mediaCode=element.error?.code;
  const repeatedDecode=decodeFailed&&mediaCode===3;
  decodeFailed=mediaCode===3;
  target=queue.target()??target??(Number.isFinite(element.currentTime)&&element.currentTime>0?element.currentTime:lastPosition);
  restorePlaying=wasPlaying;onError('');onWaiting(true);
  // Stop the failed/canceled body before probing/reloading so it can release its
  // upstream lease. Keep the same playback session, progress and signed URL.
  element.removeAttribute('src');element.load();
  probe=new AbortController();
  try{
   const response=await fetcher(source,{method:'HEAD',cache:'no-store',signal:AbortSignal.any([probe.signal,AbortSignal.timeout(15000)])});
   if(disposed)return;
   if([401,403,410].includes(response.status)){
    if(await revalidate?.()){if(!disposed)retry(500);return;}
    if(!disposed)fail('Playback access could not be renewed. Start playback again.');return;
   }
   if(response.status===404){fail('This video is no longer available.');return;}
   if([429,500,502,503,504].includes(response.status)){
    const after=response.headers.get('retry-after');const seconds=Number(after);const delay=after?(Number.isFinite(seconds)?seconds*1000:Date.parse(after)-now()):0;retry(Number.isFinite(delay)?Math.max(0,delay):0);return;
   }
   if(!response.ok){fail('Playback could not be resumed. Please try again.');return;}
   // HEAD validates metadata only. Chrome also reports SRC_NOT_SUPPORTED
   // when a temporary GET failure occurs before the first media bytes arrive.
   if(repeatedDecode&&!lastSeek){fail('This browser could not decode this video.');return;}
   retry(500,mediaCode===4?'The stream did not open. The source may be unavailable or this browser may not support the video format.':undefined);
  }catch(error){if(!disposed&&error.name!=='AbortError')retry(1000);}
 }
 function metadata(){
  lastDuration=element.duration;
  if(target!==null&&Number.isFinite(element.duration)){
   target=Math.min(Math.max(0,element.duration-.05),target);lastPosition=target;
   if(element.currentTime!==target)element.currentTime=target;
  }
 }
 function canPlay(){
  if(disposed||failed||recovering||buffer.active()||element.seeking||!reachedTarget())return;
  target=null;reloading=false;
  if(awaitingPlay)return;
  clearStall();onWaiting(false);
  if(element.paused){attempts=0;started=null;lastSeek=0;}
 }
 const playing=()=>{
  if(disposed||failed||recovering||element.paused||element.seeking||!reachedTarget())return;
  decodeFailed=false;awaitingPlay=false;wasPlaying=true;
  if(!buffer.playable())canPlay();
 };
 const pause=()=>{if(!buffer.active()&&element.paused&&!element.error&&!recovering&&!reloading){element.preload='metadata';awaitingPlay=false;wasPlaying=false;if(target===null){clearStall();onWaiting(false);}}};
 const seeked=()=>{
  if(recovering||!reachedTarget())return;
  if(Number.isFinite(element.currentTime))lastPosition=element.currentTime;
  if(!element.paused&&buffer.playable())return;
  if(element.readyState>=(element.paused?2:3))canPlay();
 };
 const time=()=>{if(Number.isFinite(element.currentTime)&&element.readyState>0){if(target===null)lastPosition=element.currentTime;if(!awaitingPlay&&!element.seeking&&!element.error&&target===null&&element.readyState>=3&&now()-lastSeek>3000){attempts=0;started=null;lastSeek=0;}}};
 // Arm startup before the browser emits any media event. A successful probe
 // or canplay alone does not mean playback actually started.
 function requestPlay(){
  element.preload='auto';
  const attempt=++playAttempt;
  awaitingPlay=true;wasPlaying=true;
  const pending=element.play();
  waiting();
  const superseded=()=>attempt!==playAttempt||disposed;
  const interrupted=()=>new DOMException('Playback attempt was replaced','AbortError');
  return pending.then(()=>{
   if(superseded())throw interrupted();
   if(!element.paused&&element.readyState>=3)playing();
  },error=>{
   if(superseded())throw interrupted();
   if(error.name==='NotAllowedError'||error.name==='AbortError'){
    awaitingPlay=false;wasPlaying=false;target=null;clearStall();onWaiting(false);
   }
   throw error;
  });
 }
 const playIntent=()=>{if(!element.paused){buffer.clear();element.preload='auto';wasPlaying=true;awaitingPlay=true;waiting();}};
 element.addEventListener('play',playIntent);element.addEventListener('pause',pause);element.addEventListener('timeupdate',time);
 return {seekBy:queue.by,seekTo:queue.to,error,metadata,canPlay,playing,seeked,waiting(){buffer.underflow();waiting();},play:requestPlay,
  stalled(){if(element.seeking||element.readyState<3)waiting();},
  startAt(position){
   if(disposed||!Number.isFinite(position)||position<0)return;
   // Keep the user gesture synchronous even if metadata has not arrived yet.
   // metadata() applies the requested resume position once duration is known.
   queue.clear();buffer.clear();target=position;lastPosition=position;
   if(position>0)buffer.seek();
   if(element.readyState>0)metadata();
   return requestPlay();
  },
  retry(){failed=false;attempts=0;started=null;decodeFailed=false;void error();},
  close(){disposed=true;buffer.clear();cancel(timer);clearStall();queue.clear();probe?.abort();element.removeEventListener('play',playIntent);element.removeEventListener('pause',pause);element.removeEventListener('timeupdate',time);}
 };
}
