// Retain one immutable unacknowledged report and one coalesced latest report.
// A lost acknowledgement retries the exact sequence/payload for server dedupe.
export function createHeartbeatQueue(sequence=0){
 let pending=null,unacknowledged=null,work=null,callbacks={},finished=false;
 function append(data){
  const playedSeconds=Math.min(45,(pending?.playedSeconds||0)+data.playedSeconds);
  pending={...data,playing:playedSeconds>0,playedSeconds};
 }
 async function drain(){
  if(finished)return;
  if(work)return work;
  if(!unacknowledged&&pending){unacknowledged={...pending,sequence:sequence+1};pending=null;}
  if(!unacknowledged)return;
  const report=unacknowledged;
  work=(async()=>{
   let accepted=false;
   try{const result=await Promise.resolve().then(()=>callbacks.send(report));sequence=report.sequence;unacknowledged=null;accepted=true;if(!finished)callbacks.acknowledged?.(result);}
   catch(error){if(!finished)callbacks.failed?.(error);}
   finally{work=null;if(accepted&&pending)void drain();}
  })();
  return work;
 }
 return {
  configure(next){callbacks=next;},
  report(data){
   if(finished)return;
   append(data);
   return drain();
  },
  finish(data){
   if(finished)return [];
   finished=true;
   if(data)append(data);
   // Include the in-flight sequence in case the close request arrives first.
   return [...(unacknowledged?[unacknowledged]:[]),...(pending?[{...pending,sequence:(unacknowledged?.sequence??sequence)+1}]:[])];
  }
 };
}
