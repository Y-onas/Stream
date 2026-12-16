import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {once} from 'node:events';
import {spawn,execFileSync} from 'node:child_process';
const chrome=process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',ffmpeg=process.env.FFMPEG_PATH||path.resolve('.tools/ffmpeg/bin/ffmpeg.exe');

test('real browser over HTTP recovers seeks and switches fullscreen orientation in one session',{skip:process.env.RUN_BROWSER_TESTS!=='1'||!existsSync(chrome)||!existsSync(ffmpeg),timeout:105000},async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'hh-seeking-')),clip=path.join(directory,'fixture.mp4'),profile=path.join(directory,'browser');
 let child;t.after(async()=>{child?.kill();await new Promise(resolve=>setTimeout(resolve,500));assert.ok(path.resolve(directory).startsWith(path.resolve(tmpdir())+path.sep));await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
 // Test-only synthetic media; production originals are never transcoded/cached.
 execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=s=108x192:r=12:d=480','-c:v','libx264','-preset','ultrafast','-crf','26','-g','12','-pix_fmt','yuv420p','-movflags','+faststart','-an','-y',clip],{windowsHide:true,timeout:25000});
 const bytes=await readFile(clip),video={id:randomUUID(),title:'Seeking fixture',filename:'fixture.mp4',mimeType:'video/mp4',sizeBytes:bytes.length,durationSeconds:480,uploadedAt:new Date().toISOString(),accessType:'FREE'},id=randomUUID(),stream=`/api/playback/${id}/stream`,assets=path.resolve('apps/web/dist');
 let authorizations=0,getFailures=0,headFailures=0,rejected=0,mediaRequests=0,headRequests=0,openingStalled=false,openingClosed=false,stallSeek=false,stalled=0,stalledClosed=false;
 const heartbeats=[];
 // HEAD can resolve the document even when the first Telegram part fails.
 let startupFailures=0;
 const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://fixture.test'),send=data=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(data));};
  try{
   if(url.pathname===stream){
    const head=req.method==='HEAD';if(head)headRequests++;else mediaRequests++;
    if(!head&&!openingStalled){openingStalled=true;res.once('close',()=>{openingClosed=true;});return;}
    if(!head&&startupFailures<2){startupFailures++;res.statusCode=502;return send({message:'Temporary part read failure'});}
    if(head?headFailures>0:getFailures>0){if(head)headFailures--;else{getFailures--;rejected++;}res.statusCode=503;res.setHeader('Retry-After','0');return send({code:'SESSION_UPSTREAM_LIMIT'});}
    const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||''),start=range?Number(range[1]):0,end=range?.[2]?Math.min(bytes.length-1,Number(range[2])):bytes.length-1;
    if(!head&&stallSeek&&start>bytes.length/2){stallSeek=false;stalled++;res.once('close',()=>{stalledClosed=true;});return;}
    if(start>end||start>=bytes.length){res.statusCode=416;return res.end();}
    res.writeHead(range&&!head?206:200,{'Content-Type':'video/mp4','Content-Length':head?bytes.length:end-start+1,'Accept-Ranges':'bytes','Cache-Control':'private, no-store',...(range&&!head?{'Content-Range':`bytes ${start}-${end}/${bytes.length}`}:{})});
    if(head)return res.end();let offset=start;
    const write=()=>{if(offset>end){clearInterval(timer);res.end();return;}const next=Math.min(end+1,offset+4096);res.write(bytes.subarray(offset,next));offset=next;};
    const timer=setInterval(write,50);res.once('close',()=>clearInterval(timer));write();return;
   }
   if(url.pathname==='/api/auth/me')return send({user:null,membership:null,csrfToken:'fixture'});
   if(url.pathname==='/api/config')return send({platformName:'Seeking fixture'});
   if(url.pathname==='/api/videos')return send({items:[video],total:1});
   if(url.pathname==='/api/playback/authorize'){authorizations++;return send({id,sequence:0,position:0,expiresAt:new Date(Date.now()+300000).toISOString(),streamUrl:stream});}
   if(url.pathname.endsWith('/renew'))return send({id,expiresAt:new Date(Date.now()+300000).toISOString()});
   if(url.pathname.endsWith('/terminate'))return send({terminated:true});
   if(url.pathname.endsWith('/heartbeat')){
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    heartbeats.push(JSON.parse(Buffer.concat(chunks)));return send({counted:false});
   }
   if(url.pathname.endsWith('/comments'))return send({available:true,items:[],total:0,nextOffset:null});
   if(url.pathname.startsWith('/api/'))return send({items:[]});
   if(url.pathname==='/sw.js'){res.statusCode=404;return res.end();}
   const file=url.pathname.startsWith('/assets/')?path.resolve(assets,'.'+url.pathname):path.join(assets,'index.html');assert.ok(file.startsWith(assets+path.sep));res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html');res.end(await readFile(file));
  }catch{if(!res.headersSent)res.statusCode=500;res.end();}
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();server.close();});
 const hostname='hh-seeking.test',origin=`http://${hostname}:${server.address().port}`;
 child=spawn(chrome,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--no-proxy-server',`--host-resolver-rules=MAP ${hostname} 127.0.0.1`,'--autoplay-policy=no-user-gesture-required','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{windowsHide:true,stdio:'ignore'});
 const wait=async(check,label)=>{for(let n=0;n<300;n++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,100));}assert.fail(label||'seeking condition timed out');};
 let debugPort;await wait(async()=>{try{debugPort=Number((await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);return debugPort>0;}catch{return false;}});
 const pages=await(await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json(),socket=new WebSocket(pages.find(page=>page.type==='page').webSocketDebuggerUrl);await once(socket,'open');t.after(()=>socket.close());let next=0;const pending=new Map();
 socket.addEventListener('message',event=>{const data=JSON.parse(event.data);if(data.id){const task=pending.get(data.id);pending.delete(data.id);data.error?task.reject(Error(data.error.message)):task.resolve(data.result);}});
 const cdp=(method,params={})=>new Promise((resolve,reject)=>{const id=++next;pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});
 const evaluate=async (expression,userGesture=false)=>{const result=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture});assert.equal(result.exceptionDetails,undefined);return result.result.value;};
 await cdp('Page.enable');await cdp('Page.navigate',{url:`${origin}/video/${video.id}`});
 await wait(()=>evaluate('(()=>{const el=document.querySelector("video");return !!document.querySelector(".player-error")||el&&!el.error&&!el.paused&&el.currentTime>0;})()'),'playback starts after the initial Range hangs');
 assert.equal(await evaluate('document.querySelector(".player-error")?.innerText||""'),'');
 assert.equal(startupFailures,2,'temporary GET failures recovered despite successful HEAD');
 assert.equal(openingClosed,true,'startup recovery cancels the stalled request');
 assert.equal(authorizations,1,'startup recovery reuses the original session');
 await wait(()=>evaluate('!!document.querySelector("video")&&document.querySelectorAll(".player-skip").length===2&&[...document.querySelectorAll(".player-skip")].every(button=>!button.disabled)'),'initial metadata');
 assert.equal(await evaluate('window.isSecureContext'),false);
 await evaluate('window.seekingFixture=document.querySelector("video");window.seekingFixture.pause();window.seekingFixture.currentTime=0;window.actualSeeks=0;window.seekingFixture.addEventListener("seeking",()=>window.actualSeeks++);true');
 getFailures=2;headFailures=1;
 await evaluate('(()=>{const next=[...document.querySelectorAll(".player-skip")].find(button=>button.dataset.seek==="forward");for(let n=0;n<8;n++)next.click();return true;})()');
 await wait(()=>rejected===2,'transient failures exercised');
 await wait(()=>evaluate('(()=>{const el=document.querySelector("video");return el&&!el.error&&el.currentTime>=79&&el.currentTime<=81&&el.readyState>=2;})()'),'automatic recovery at the latest target');
 assert.equal(await evaluate('!!document.querySelector(".player-error")'),false);assert.equal(authorizations,1,'recovery must reuse its authorized playback session');assert.ok(headRequests>=1);assert.ok(mediaRequests<12,'click bursts must not create an unbounded request storm');
 assert.equal(await evaluate('document.querySelector("video")===window.seekingFixture'),true);assert.equal(await evaluate('document.querySelector("video").paused'),true,'a paused video must stay paused');
 await evaluate('document.querySelector("video").play().then(()=>true)');await wait(()=>evaluate('!document.querySelector("video").paused'));
 getFailures=1;await evaluate('(()=>{const next=[...document.querySelectorAll(".player-skip")].find(button=>button.dataset.seek==="forward");next.click();next.click();return true;})()');
 await wait(()=>rejected===3,'playing seek failure exercised');await wait(()=>evaluate('(()=>{const el=document.querySelector("video");return el&&!el.error&&!el.paused&&el.currentTime>=99&&el.readyState>=2;})()'),'play intent restored after recovery');
 assert.equal(await evaluate('!!document.querySelector(".player-error")'),false);assert.equal(authorizations,1);
 await evaluate('document.querySelector("video").currentTime=120;true');
 await wait(()=>evaluate('(()=>{const el=document.querySelector("video");return !el.seeking&&el.currentTime>=120&&el.readyState>=3;})()'),'playing near 2 minutes');
 stallSeek=true;
 await evaluate(`(()=>{
  const slider=document.querySelector('[aria-label="Seek video"]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'420');
  slider.dispatchEvent(new Event('input',{bubbles:true}));
  slider.dispatchEvent(new Event('change',{bubbles:true}));
  return true;
 })()`);
 await wait(()=>evaluate('document.querySelector("video").currentTime>=419'),'timeline applied the seven-minute target');
 await wait(()=>stalled===1,'seven-minute Range request stalled');
 await wait(()=>evaluate('(()=>{const el=document.querySelector("video");return !el.error&&!el.paused&&!el.seeking&&el.currentTime>=415&&el.currentTime<=425&&el.readyState>=3;})()'),'stalled seek recovered near 7 minutes');
 assert.equal(stalledClosed,true,'recovery must cancel the abandoned Range request');
 assert.equal(await evaluate('!!document.querySelector(".player-error")'),false);assert.equal(authorizations,1);
 await wait(()=>heartbeats.some(report=>report.position>420&&report.playedSeconds>1&&!report.seeking),'post-seek playing time is reported for views');

 const button=label=>`document.querySelector('[aria-label="${label}"]')`;
 const click=label=>evaluate(`${button(label)}.click();true`,true);
 const orientation=()=>evaluate(`(() => {
   const frame=document.querySelector('.player-frame'),video=frame.querySelector('video'),toggle=frame.querySelector('.player-orientation');
   return {mode:frame.dataset.fullscreen,portrait:toggle?.getAttribute('aria-pressed'),color:toggle&&getComputedStyle(toggle).color,ratio:video.offsetWidth/video.offsetHeight,videoIsOriginal:video===window.seekingFixture};
 })()`);
 assert.equal(await evaluate(`!!${button('Portrait mode')}`),false);
 await click('Enter fullscreen');
 await wait(async()=>(await orientation()).portrait==='false','landscape toggle visible inside fullscreen');
 // Headless Chrome can deny native fullscreen even with a user gesture.
 assert.equal(await evaluate('document.fullscreenElement?.classList.contains("player-frame")??false'),(await orientation()).mode==='native');
 assert.ok(Math.abs((await orientation()).ratio-16/9)<.02);
 await click('Portrait mode');
 await wait(async()=>(await orientation()).color==='rgb(255, 159, 48)','portrait icon turns orange');
 const portrait=await orientation();
 assert.equal(portrait.portrait,'true');
 assert.ok(Math.abs(portrait.ratio-9/16)<.02);
 await click('Portrait mode');
 await wait(async()=>(await orientation()).color==='rgb(255, 255, 255)','landscape icon returns to its normal color');
 const landscape=await orientation();
 assert.equal(landscape.portrait,'false');
 assert.ok(Math.abs(landscape.ratio-16/9)<.02);
 assert.equal(landscape.videoIsOriginal,true,'the orientation button does not replace the video');
 await click('Exit fullscreen');
 await wait(()=>evaluate(`!document.fullscreenElement&&!${button('Portrait mode')}`),'the toggle is hidden again on exit');

 await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true,screenOrientation:{type:'portraitPrimary',angle:0}});
 await cdp('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
 await evaluate(`Object.defineProperties(document.querySelector('.player-frame'),{requestFullscreen:{value:undefined},webkitRequestFullscreen:{value:undefined}});true`);
 await click('Enter fullscreen');
 await wait(async()=>(await orientation()).mode==='viewport','fullscreen fallback for touch browsers');
 assert.equal(await evaluate('document.querySelector(".player-screen").offsetWidth>document.querySelector(".player-screen").offsetHeight'),true,'landscape controls rotate to fit an upright phone');
 await click('Portrait mode');
 assert.equal((await orientation()).portrait,'true');
 assert.ok(Math.abs((await orientation()).ratio-9/16)<.02);
 await click('Exit fullscreen');
 assert.equal(await evaluate(`!!${button('Portrait mode')}`),false);
 assert.equal(await evaluate('document.querySelector(".back-link").inert'),false);
 // Exercise the same timeline a viewer uses, with no second click on Play.
 const jump=seconds=>evaluate(`(()=>{
  const slider=document.querySelector('[aria-label="Seek video"]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,'${seconds}');
  slider.dispatchEvent(new Event('input',{bubbles:true}));
  return true;
 })()`);
 const advancing=seconds=>evaluate(`(()=>{
  const video=document.querySelector('video');
  return video===window.seekingFixture&&!video.paused&&!video.seeking&&!video.error&&
   video.currentTime>${seconds}&&video.currentTime<${seconds+10}&&!document.querySelector('.player-loading,.player-error');
 })()`);
 await jump(60);
 await wait(()=>advancing(61),'playing at 1:00');
 await evaluate('window.seekPauses=0;window.seekingFixture.addEventListener("pause",()=>window.seekPauses++);true');
 await jump(300);
 await wait(()=>advancing(303),'playback continues past 5:03 after jumping from 1:00');
 assert.equal(await evaluate('window.seekPauses'),0,'the player paused itself after seeking');
 await jump(360);
 await wait(()=>advancing(362),'second jump to 6:00 also resumes automatically');
 assert.equal(authorizations,1,'both fullscreen modes keep the same playback session');
});
