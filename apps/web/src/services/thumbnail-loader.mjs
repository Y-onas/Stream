const requests=new Map();
const RETRYABLE=new Set([202,429,500,502,503,504]);

function wait(ms,signal){
  return new Promise(resolve=>{
    const finish=()=>{clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();};
    const timer=setTimeout(finish,ms);
    signal.addEventListener('abort',finish,{once:true});
  });
}

async function fetchCover(url,signal){
  const end=Date.now()+120000;
  let backoff=3000;
  while(!signal.aborted&&Date.now()<end){
    let retryAfter=0;
    try{
      // Completed JPEGs use the browser cache. Pending responses are no-store.
      const response=await fetch(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(12000)])});
      if(response.status===200&&response.headers.get('content-type')?.startsWith('image/jpeg'))return await response.blob();
      await response.body?.cancel();
      if(!RETRYABLE.has(response.status))return null;
      retryAfter=Number(response.headers.get('retry-after'))*1000;
    }catch{
      if(signal.aborted)return null;
    }
    const delay=Math.max(backoff,Number.isFinite(retryAfter)?retryAfter:0);
    if(signal.aborted||Date.now()+delay>=end)break;
    await wait(delay,signal);
    backoff=Math.min(15000,Math.ceil(backoff*1.5));
  }
  return null;
}

export function loadThumbnail(url,signal){
  if(signal.aborted)return Promise.resolve(null);
  let entry=requests.get(url);
  if(!entry){
    const controller=new AbortController();
    entry={controller,users:0,promise:fetchCover(url,controller.signal)};
    requests.set(url,entry);
  }
  entry.users++;
  let subscribed=true;
  const release=()=>{
    if(!subscribed)return;
    subscribed=false;
    signal.removeEventListener('abort',release);
    if(--entry.users===0){
      requests.delete(url);
      entry.controller.abort();
    }
  };
  signal.addEventListener('abort',release,{once:true});
  return entry.promise.finally(release);
}
