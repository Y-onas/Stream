import {useEffect,useRef} from 'react';
import {api} from '../services/api.mjs';
import {useAccount} from './useAccount';
import {createHeartbeatQueue} from '../services/heartbeat-queue.mjs';
import {isBuffering} from '../services/playback-buffer.mjs';
export function useQualifiedView(player,video,revision,enabled,authorizedSessionId,initialSequence,finalReports,{onDenied,onCounted}){
 const account=useAccount(),statistics=useRef(null),latest=useRef(null);
 latest.current={onDenied,onCounted,refreshLibrary:account.refreshLibrary};
 useEffect(()=>{
  const el=player.current;if(!el||!video||!enabled||!authorizedSessionId)return;
  if(statistics.current?.id!==authorizedSessionId)statistics.current={id:authorizedSessionId,queue:createHeartbeatQueue(initialSequence)};
  const session=statistics.current;let disposed=false,state='BUFFERING',seeking=false,played=0,previous=el.currentTime,previousTime=performance.now(),timer,qualified=false;
  session.queue.configure({send:report=>api(`/playback/${session.id}/heartbeat`,{method:'POST',keepalive:true,signal:AbortSignal.timeout(10000),json:report}),acknowledged:result=>{
   if(!qualified&&result.qualified){qualified=true;void latest.current.refreshLibrary();}
   if(result.counted)latest.current.onCounted?.();
  },failed:error=>{if(!disposed&&[401,403,404,410].includes(error.status))void latest.current.onDenied?.();}});
  function sample(){const at=performance.now(),elapsed=(at-previousTime)/1000,advance=el.currentTime-previous;
   if(state==='PLAYING'&&!seeking&&!el.seeking&&document.visibilityState==='visible'&&elapsed>0&&advance>0&&advance<=elapsed*2.5+1)played=Math.min(45,played+Math.min(elapsed,advance));
   previous=el.currentTime;previousTime=at;
  }
  function packet(position=el.currentTime){
   if(!Number.isFinite(position))return;
   const seconds=played;played=0;return {position,state,playing:seconds>0,seeking,playedSeconds:seconds};
  }
  function send(data){if(data)void session.queue.report(data);}
  function report(){sample();send(packet());schedule();}
  function schedule(){clearTimeout(timer);timer=setTimeout(report,!qualified&&state==='PLAYING'?10000:30000);}
  const playbackState=()=>isBuffering(el)?'BUFFERING':el.paused||el.ended?'PAUSED':el.readyState>=3?'PLAYING':'BUFFERING';
  const playing=()=>{sample();state=playbackState();report();};
  const pause=()=>{sample();state=isBuffering(el)?'BUFFERING':'PAUSED';report();};
  const waiting=()=>{sample();state='BUFFERING';report();};
  const seekStart=()=>{
   if(!seeking&&played>0)send(packet(previous));
   seeking=true;report();
  };
  const seekEnd=()=>{sample();seeking=false;state=playbackState();report();};
  const loaded=()=>{state=playbackState();report();};
  const timeupdate=()=>{
   // A seek inside buffered media may complete without another playing event.
   if(state==='BUFFERING'&&!seeking&&!el.seeking&&playbackState()==='PLAYING'){sample();state='PLAYING';report();return;}
   sample();
  };
  const finish=id=>{
   if(id!==session.id)return [];
   sample();state='DISCONNECTED';return session.queue.finish(packet());
  };
  finalReports.current=finish;
  const events={playing,pause,bufferpause:pause,ended:pause,waiting,seeking:seekStart,seeked:seekEnd,loadedmetadata:loaded,timeupdate};
  for(const [name,fn]of Object.entries(events))el.addEventListener(name,fn);
  if(el.readyState>0)loaded();else schedule();
  return()=>{disposed=true;clearTimeout(timer);for(const [name,fn]of Object.entries(events))el.removeEventListener(name,fn);};
 },[video?.id,revision,enabled,account.user?.id,authorizedSessionId]);
}
