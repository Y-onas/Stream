// Only count contiguous data at the playhead. An old range from before a
// seek, or a later range beyond a gap, can't keep the current frame playing.
export function bufferedSeconds(element){
 const ranges=element.buffered,position=element.currentTime;
 for(let i=0;i<(ranges?.length??0);i++){
  if(ranges.start(i)<=position+.05&&ranges.end(i)>position)return ranges.end(i)-position;
 }
 return 0;
}

const holds=new WeakMap();
export const isBuffering=element=>holds.has(element);
export function pauseWhileBuffering(element){
 const pause=holds.get(element);
 if(!pause)return false;
 pause();
 return true;
}

// The native player owns the download and decoder. Briefly hold playback
// only once the browser has playable frames. No second URL or media fetch.
export function createPlaybackBuffer({element,schedule,cancel,now,onHold,onResume,onPause}){
 let pending='startup',started=false,stalls=0,lastStall=-Infinity,timer;
 const active=()=>holds.has(element);
 function clear(){
  cancel(timer);
  timer=undefined;
  element.removeEventListener('progress',check);
  holds.delete(element);
 }
 function finish(resume){
  if(!active())return;
  clear();
  if(resume)onResume();
  else{
   onPause();
   element.dispatchEvent(new Event('bufferpause'));
  }
 }
 let goal=0,deadline=0;
 function check(){
  if(!active())return;
  cancel(timer);
  if(element.error||element.ended||!element.src){clear();return;}
  const remaining=deadline-now();
  if(remaining<=0||(!element.seeking&&bufferedSeconds(element)>=goal)){
   finish(true);
   return;
  }
  timer=schedule(check,Math.min(remaining,250));
 }
 function playable(){
  if(active())return true;
  if(element.paused||element.seeking||element.ended||element.error||element.readyState<3)return false;
  started=true;
  if(!pending)return false;
  const kind=pending;
  pending=null;
  if(!element.buffered||!Number.isFinite(element.duration))return false;
  if(now()-lastStall>30000)stalls=0;
  if(kind==='stall'){
   lastStall=now();
   stalls=Math.min(3,stalls+1);
  }
  const seconds=kind==='startup'?2:stalls>=3?10:stalls>=2?8:5;
  goal=Math.min(seconds*(element.playbackRate||1),element.duration-element.currentTime-.1);
  if(goal<=0||bufferedSeconds(element)>=goal)return false;
  // Some mobile browsers suspend downloads on pause even with preload=auto.
  // Never let a target delay the first frame or recovery indefinitely.
  deadline=now()+(kind==='startup'?800:stalls>=2?8000:5000);
  holds.set(element,()=>finish(false));
  onHold();
  element.pause();
  element.addEventListener('progress',check);
  check();
  return true;
 }
 return {
  active,playable,clear,
  seek(){pending='seek';},
  underflow(){if(started&&!active()&&!element.paused&&!pending)pending='stall';},
  resume(){finish(true);}
 };
}
