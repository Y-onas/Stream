// One video page per browser tab. Wait for a departed page's release before
// authorizing its replacement, including when the old authorization arrives late.
let closing=Promise.resolve();
export function createPlaybackLifecycle({authorize,terminate,onSourceWait}){
 let closed=false,release,session,cancelWait;
 async function open(){
  if(closed)return null;
  try{return await authorize();}
  catch(error){
   if(closed)return null;
   // The API rejects a source cooldown before it creates a session. Retry once
   // with the same request ID at its deadline, without holding a VIP slot.
   const seconds=error.retryAfter;
   if(error.status!==503||error.code!=='SOURCE_TEMPORARY'||
      !Number.isInteger(seconds)||seconds<1||seconds>900)throw error;
   onSourceWait?.(seconds);
   await new Promise(resolve=>{
    const timer=setTimeout(resolve,seconds*1000);
    cancelWait=()=>{clearTimeout(timer);resolve();};
   });
   cancelWait=undefined;
   if(closed)return null;
   onSourceWait?.(0);
   return authorize();
  }
 }
 const ready=closing.then(open).then(value=>{session=value;return value;});
 function close(){
  if(closed)return release;
  closed=true;
  cancelWait?.();
  // Start keepalive fetch synchronously during pagehide when the session is
  // known; a departing document may not run another promise continuation.
  let result;try{result=session?terminate(session):ready.then(value=>value?terminate(value):undefined);}catch{result=Promise.reject();}
  release=Promise.resolve(result).then(()=>true,()=>false);
  closing=Promise.all([closing,release]).then(()=>undefined);
  return release;
 }
 return {ready,close};
}
