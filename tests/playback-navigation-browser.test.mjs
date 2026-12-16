import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {once} from 'node:events';
import {spawn} from 'node:child_process';

const chrome=process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe';
// A 16x16 JPEG generated from FFmpeg's test pattern for cache verification.
const cover=Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABqAAEBAQAAAAAAAAAAAAAAAAAFAwcBAQEAAAAAAAAAAAAAAAAAAAAGEAABAwQCAgMBAAAAAAAAAAADBAECERIFEwYUIQAWFSIkEQADAQABBAIDAQAAAAAAAAAEAQMCBSEAExEHBjIxIxT/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwDLjT5EtzSlFjHuYInUTu6wxACMMZlMY6i0Yhxr5mUkY1do1q7N7biPzvjudkBF/MpdJBftb68yV0bhK7K2VE2I3T2zeO5i673srf49Z40UBFHLce4+0oU/SHEhabjItEjltUiFNvN+ry0YVK7VeEXo/qOOVY+HDY8Y6WrJtdkvjjqCOqGinlpLoo3PS7sdL9anfuWftxV9cr8sfZjSTswRMhiCB8sb/XaqhArDtonf94ZYwzfiacZy9/lbH67oOd+vDMvlBblVIUYcwO11WarasNsFY8V1nREOrwtU0569eDeevf8A/9k=','base64');
test('real browser over HTTP: silent VIP authorization, renewal, denial and navigation cleanup',{skip:process.env.RUN_BROWSER_TESTS!=='1'||!existsSync(chrome),timeout:90000},async t=>{
 const active=new Set(),events=[],userId=randomUUID(),liked=new Set(),saved=new Set();let delayNext=false,shortGrant=true,entitled=true,signedIn=true,accountFailure=false,denial=null,renewalDenial=null,accountRequests=0,renewals=0,mediaRequests=0,holdLibrary=false,heldLibrary=null,failLibrary=false;
 t.after(()=>heldLibrary?.());
 const membership={id:randomUUID(),status:'ACTIVE',expiresAt:new Date(Date.now()+3600000).toISOString()};
 const videos=Array.from({length:3},(_,n)=>({id:randomUUID(),title:`Navigation fixture ${n}`,filename:'fixture.mp4',mimeType:'video/mp4',sizeBytes:1024,durationSeconds:120,uploadedAt:new Date().toISOString(),accessType:'VIP'}));
 const coverPath=`/api/videos/${videos[0].id}/thumbnail`;
 videos[0].thumbnailUrl=`${coverPath}?v=${'a'.repeat(64)}`;
 let coverRequests=0,scrollFixture=false,sourceWait,detailRequests=0;
 let supportContacts=[];
 const requestReference='HH-1234567890ABCDEF',supportMessage=`Help with ${requestReference}`;
 const assets=path.resolve('apps/web/dist');
 const server=http.createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,'http://fixture.test');
   if(url.pathname.startsWith('/api/')){
    res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
    const send=data=>res.end(JSON.stringify(data));
    if(url.pathname==='/api/auth/me'){accountRequests++;if(accountFailure){res.statusCode=503;return send({message:'Temporary fixture outage.'});}return send({user:signedIn?{id:userId,username:'FixtureViewer'}:null,membership:signedIn&&entitled?membership:null,csrfToken:'fixture'});}
    if(url.pathname==='/api/config')return send({platformName:'Navigation fixture',registrationOpen:true,supportContacts});
    if(url.pathname===`/api/subscription-requests/${requestReference}`)return send({reference:requestReference,planName:'Monthly',amountMinor:99000,currency:'ETB',username:'FixtureViewer',status:'PENDING',handoff:{message:supportMessage,contacts:[]}});
    if(url.pathname==='/api/me/library'){
     if(failLibrary){failLibrary=false;res.statusCode=503;return send({message:'Temporary library outage.'});}
     const snapshot={userId,savedIds:[...saved],likedIds:[...liked],counts:{watched:0,liked:liked.size,saved:saved.size},membership:entitled?membership:null};if(holdLibrary){holdLibrary=false;heldLibrary=()=>{send(snapshot);heldLibrary=null;};return;}return send(snapshot);
    }
    const reaction=/^\/api\/me\/videos\/([^/]+)\/(liked|saved)$/.exec(url.pathname);
    if(reaction){
     const bytes=[];for await(const chunk of req)bytes.push(chunk);const {selected}=JSON.parse(Buffer.concat(bytes)),collection=reaction[2]==='liked'?liked:saved;
     if(selected)collection.add(reaction[1]);else collection.delete(reaction[1]);
     failLibrary=true;return send({videoId:reaction[1],selected});
    }
    if(url.pathname==='/api/videos'){
     if(!scrollFixture)return send({items:videos,total:videos.length});
     const offset=Number(url.searchParams.get('cursor')||0),limit=Number(url.searchParams.get('limit')||24);
     return send({items:videos.slice(offset,offset+limit),total:videos.length,nextCursor:offset+limit<videos.length?String(offset+limit):null});
    }
    if(url.pathname.endsWith('/trending'))return send({available:true,period:'day',items:scrollFixture?videos.slice(0,8):[videos[0]]});
    if(scrollFixture&&url.pathname.startsWith('/api/videos/')&&!/\/(thumbnail|comments)$/.test(url.pathname)){
     detailRequests++;
     return send(videos.find(video=>url.pathname===`/api/videos/${video.id}`)||{});
    }
    if(url.pathname===coverPath&&req.url===videos[0].thumbnailUrl){
     if(++coverRequests===1){res.statusCode=202;res.setHeader('Retry-After','3');return send({status:'pending'});}
     res.setHeader('Content-Type','image/jpeg');res.setHeader('Cache-Control','private, max-age=300');return res.end(cover);
    }
    if(url.pathname==='/api/playback/authorize'){
     const bytes=[];for await(const chunk of req)bytes.push(chunk);const body=JSON.parse(Buffer.concat(bytes));
     if(sourceWait&&body.videoId===sourceWait.videoId){
      if(!sourceWait.started){
       sourceWait.started=Date.now();sourceWait.requestId=body.requestId;
       res.statusCode=503;res.setHeader('Retry-After','2');
       return send({code:'SOURCE_TEMPORARY',message:'The video source is temporarily unavailable. Please try again shortly.'});
      }
      sourceWait.elapsed=Date.now()-sourceWait.started;
      sourceWait.retryId=body.requestId;
     }
     events.push({type:'authorize',video:body.videoId,requestId:body.requestId,priorActive:active.size});
     const needsVip=videos.find(video=>video.id===body.videoId)?.accessType==='VIP';
     if(denial||(needsVip&&(!entitled||!signedIn))){res.statusCode=denial?.status||403;return send(denial||{code:'MEMBERSHIP_REQUIRED',message:'An active VIP membership is required.'});}
     if(active.size>=2){res.statusCode=429;return send({message:'Two VIP videos are already active.',code:'VIP_STREAM_LIMIT'});}
     const id=randomUUID();active.add(id);if(delayNext){delayNext=false;await new Promise(resolve=>setTimeout(resolve,400));}
     const expiresAt=new Date(Date.now()+(shortGrant?45000:300000)).toISOString();shortGrant=false;
     return send({id,sequence:0,position:0,expiresAt,streamUrl:`/api/playback/${id}/stream`});
    }
    const renewal=/^\/api\/playback\/([^/]+)\/renew$/.exec(url.pathname);
    if(renewal){renewals++;if(renewalDenial){active.delete(renewal[1]);res.statusCode=renewalDenial.status;return send(renewalDenial);}return send({id:renewal[1],expiresAt:new Date(Date.now()+300000).toISOString()});}
    const termination=/^\/api\/playback\/([^/]+)\/terminate$/.exec(url.pathname);
    if(termination){active.delete(termination[1]);events.push({type:'terminate',id:termination[1]});return send({terminated:true});}
    if(url.pathname.endsWith('/heartbeat'))return send({counted:false});
    if(url.pathname.endsWith('/stream'))mediaRequests++;
    if(url.pathname.endsWith('/stream')){res.statusCode=503;return send({message:'No media in this navigation fixture.'});}
    if(url.pathname.endsWith('/thumbnail')){res.statusCode=404;return send({message:'No cover for this fixture.'});}
    if(url.pathname.endsWith('/comments'))return send({available:true,items:[],total:0,nextOffset:null});
    if(url.pathname.endsWith('/progress'))return send({progress:null});
    return send({items:[]});
   }
   if(url.pathname==='/sw.js'){res.statusCode=404;return res.end();}
   const file=url.pathname.startsWith('/assets/')?path.resolve(assets,'.'+url.pathname):path.join(assets,'index.html');
   assert.ok(file.startsWith(assets+path.sep));
   res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html');res.end(await readFile(file));
  }catch{if(!res.headersSent)res.statusCode=500;res.end();}
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();server.close();});
 const profile=await mkdtemp(path.join(tmpdir(),'hh-navigation-'));
 const hostname='hh-playback.test',origin=`http://${hostname}:${server.address().port}`;
 const child=spawn(chrome,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--no-proxy-server',`--host-resolver-rules=MAP ${hostname} 127.0.0.1`,'--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{windowsHide:true,stdio:'ignore'});
 t.after(async()=>{child.kill();await new Promise(resolve=>setTimeout(resolve,500));assert.ok(path.resolve(profile).startsWith(path.resolve(tmpdir())+path.sep));await rm(profile,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
 const wait=async(check,message='Browser navigation condition timed out')=>{for(let n=0;n<150;n++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,100));}assert.fail(message);};
 let debugPort;await wait(async()=>{try{debugPort=Number((await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);return debugPort>0;}catch{return false;}});
 const pages=await(await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json(),socket=new WebSocket(pages.find(page=>page.type==='page').webSocketDebuggerUrl);await once(socket,'open');t.after(()=>socket.close());let next=0;const pending=new Map();
 socket.addEventListener('message',event=>{const data=JSON.parse(event.data);if(data.id){const task=pending.get(data.id);pending.delete(data.id);data.error?task.reject(Error(data.error.message)):task.resolve(data.result);}});
 const cdp=(method,params={})=>new Promise((resolve,reject)=>{const id=++next;pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});
 const evaluate=async expression=>{const result=await cdp('Runtime.evaluate',{expression,returnByValue:true});assert.equal(result.exceptionDetails,undefined);return result.result.value;};
 const click=async selector=>{await wait(()=>evaluate(`!!document.querySelector(${JSON.stringify(selector)})`));return evaluate(`(()=>{const link=document.querySelector(${JSON.stringify(selector)});if(!link)return false;link.click();return true;})()`);};
 await cdp('Page.enable');await cdp('Page.navigate',{url:origin+'/'});
 await wait(()=>evaluate(`!!document.querySelector('a[href="/video/${videos[0].id}"]')`));
 const coverVisible=()=>evaluate('document.querySelector(".trending-section .video-thumbnail img")?.naturalWidth===16');
 await wait(coverVisible);
 assert.equal(coverRequests,2,'cards share the pending poll and receive a JPEG');
 assert.equal(await evaluate('window.isSecureContext'),false);
 assert.equal(await evaluate('typeof crypto.randomUUID'),'undefined');
 async function pickSort(name){
  return evaluate(`[...document.querySelectorAll('[aria-label="Sort videos"] button')].find(button=>button.textContent===${JSON.stringify(name)}).click();true`);
 }
 const activeSort=()=>evaluate('document.querySelector(\'[aria-label="Sort videos"] button[aria-pressed="true"]\')?.textContent');
 const initialAccountRequests=accountRequests;delayNext=true;
 for(const [index,video]of videos.entries()){
  const sort=['Longest','Most Viewed','Latest'][index];await pickSort(sort);
  assert.equal(await activeSort(),sort);
  assert.equal(await click(`a[href="/video/${video.id}"]`),true);await wait(()=>active.size===1);
  await wait(()=>evaluate('!!document.querySelector(".player-frame")'));
  const view=await evaluate('({player:!!document.querySelector(".player-frame"),gate:!!document.querySelector(".membership-gate"),text:document.body.innerText})');
  assert.equal(view.player&&!view.gate&&!/checking playback access|are you vip/i.test(view.text),true,JSON.stringify({index,...view}));
  if(index===0){
   assert.equal(await evaluate('!!document.querySelector("video")'),false);
   assert.equal(mediaRequests,0,'no browser media request before the grant');
   await wait(()=>evaluate('!!document.querySelector("video")'));
   await evaluate('window.fixturePlayer=document.querySelector("video");true');accountFailure=true;
   await evaluate('dispatchEvent(new Event("focus"))');await wait(()=>renewals===1&&accountRequests>initialAccountRequests);
   assert.equal(await evaluate('document.querySelector("video")===window.fixturePlayer&&!document.querySelector(".membership-gate")'),true);
   assert.equal(events.filter(event=>event.type==='authorize').length,1);assert.equal(events.filter(event=>event.type==='terminate').length,0);accountFailure=false;
   for(const [text,collection] of [['Like',liked],['Save',saved]]){
    await evaluate(`[...document.querySelectorAll('.video-heading button')].find(button=>button.textContent===${JSON.stringify(text)}).click();true`);
    await wait(()=>collection.has(video.id));
    await wait(()=>evaluate(`[...document.querySelectorAll('.video-heading button[aria-pressed="true"]')].some(button=>button.textContent===${JSON.stringify(text==='Like'?'Liked':'Saved')})`));
    await wait(()=>evaluate('!!document.querySelector(".account-library-error button")'));
    await click('.account-library-error button');
    await wait(()=>evaluate('!document.querySelector(".account-library-error")'));
   }
  }
  await wait(()=>evaluate('!!document.querySelector("a.back-link")'));
  if(index===1)await evaluate('history.back();true');else assert.equal(await click('a.back-link'),true);
  await wait(()=>active.size===0);await wait(async()=>await activeSort()===sort);
  if(index===0){
   await wait(coverVisible);
   assert.equal(coverRequests,2,'returning from playback uses the browser-cached JPEG');
  }
 }
 delayNext=true;assert.equal(await click(`a[href="/video/${videos[0].id}"]`),true);await wait(()=>active.size===1);
 await wait(()=>evaluate('!!document.querySelector("a.back-link")'));assert.equal(await click('a.back-link'),true);
 await wait(()=>evaluate(`!!document.querySelector('a[href="/video/${videos[1].id}"]')`));assert.equal(await click(`a[href="/video/${videos[1].id}"]`),true);
 await wait(()=>events.filter(event=>event.type==='authorize').length===5&&active.size===1);
 assert.equal(await click('a.back-link'),true);await wait(()=>active.size===0);
 assert.equal(events.filter(event=>event.type==='terminate').length,5);
 assert.equal(accountRequests,initialAccountRequests+1,'movie navigation must not refetch membership');
 assert.ok(events.filter(event=>event.type==='authorize').every(event=>event.priorActive===0));
 assert.equal(await evaluate('sessionStorage.length'),0);
 // A full document departure uses pagehide/keepalive, not React route cleanup.
 assert.equal(await click(`a[href="/video/${videos[2].id}"]`),true);
 await wait(()=>evaluate('!!document.querySelector("video")'));
 assert.equal(active.size,1);await cdp('Page.navigate',{url:'about:blank'});await wait(()=>active.size===0);
 assert.equal(events.filter(event=>event.type==='terminate').length,6);
 // Reload restores the authenticated account; playback still opens directly.
 await cdp('Page.navigate',{url:`${origin}/video/${videos[0].id}`});
 await wait(()=>evaluate('!!document.querySelector("video")'));
 assert.equal(await evaluate('!!document.querySelector(".membership-gate")'),false);
 assert.equal(await click('a.back-link'),true);await wait(()=>active.size===0);
 // An expired/revoked playback session is a playback error, not an upgrade.
 denial={status:401,code:'PLAYBACK_SESSION_REVOKED',message:'This playback session was ended.'};
 assert.equal(await click(`a[href="/video/${videos[1].id}"]`),true);
 await wait(()=>evaluate('document.querySelector(".player-error")?.innerText.includes("This playback session was ended.")'));
 assert.equal(await evaluate('!!document.querySelector(".membership-gate")'),false);
 assert.equal(await click('a.back-link'),true);denial=null;
 // Losing the initial viewer cookie must not strand this tab's request key.
 denial={status:409,code:'PLAYBACK_REQUEST_CONFLICT',message:'Playback request belongs to another session. Please try again.'};
 assert.equal(await click(`a[href="/video/${videos[0].id}"]`),true);
 await wait(()=>evaluate('document.querySelector(".player-error")?.innerText.includes("Please try again.")'));
 const conflicted=events.filter(event=>event.type==='authorize').at(-1).requestId;
 denial=null;assert.equal(await click('.player-error .gold-button'),true);
 await wait(()=>evaluate('!!document.querySelector("video")'));
 assert.notEqual(events.filter(event=>event.type==='authorize').at(-1).requestId,conflicted);
 assert.equal(await click('a.back-link'),true);await wait(()=>active.size===0);entitled=false;
 // A known non-member is gated immediately, without initializing a player.
 const beforeNonMemberRefresh=accountRequests;await evaluate('dispatchEvent(new Event("focus"))');await wait(()=>accountRequests>beforeNonMemberRefresh);
 await wait(()=>evaluate('!!document.querySelector(".vip-locked")'));
 const beforeNonMember={authorizations:events.filter(event=>event.type==='authorize').length,media:mediaRequests};
 assert.equal(await click(`a[href="/video/${videos[2].id}"]`),true);
 await wait(()=>evaluate('!!document.querySelector(".membership-gate .gold-button")'));
 assert.equal(await evaluate('document.querySelector(".membership-gate .gold-button").getAttribute("href")'),`/premium?video=${videos[2].id}`);
 assert.equal(await evaluate('!!document.querySelector("video")?.getAttribute("src")'),false);
 assert.equal(await evaluate('!!document.querySelector("video")'),false);
 await new Promise(resolve=>setTimeout(resolve,200));assert.equal(mediaRequests,beforeNonMember.media);assert.equal(events.filter(event=>event.type==='authorize').length,beforeNonMember.authorizations);
 // Hold an old non-member library snapshot across approval. It must never
 // overwrite the active membership or terminate the new valid playback.
 holdLibrary=true;await evaluate('dispatchEvent(new Event("focus"))');await wait(()=>heldLibrary!==null);
 entitled=true;
 await evaluate('dispatchEvent(new Event("focus"))');
 await wait(()=>evaluate('!!document.querySelector("video")'));
 assert.equal(await evaluate('!!document.querySelector(".membership-gate")'),false);
 await evaluate('window.fixturePlayer=document.querySelector("video");true');
 const beforeStale=events.filter(event=>event.type==='terminate').length;
 heldLibrary();await new Promise(resolve=>setTimeout(resolve,200));
 assert.equal(await evaluate('document.querySelector("video")===window.fixturePlayer&&!document.querySelector(".membership-gate")'),true,'stale membership removed active playback');
 assert.equal(events.filter(event=>event.type==='terminate').length,beforeStale);
 // A real revocation stops the player and presents a single membership option.
 entitled=false;renewalDenial={status:410,code:'PLAYBACK_SESSION_EXPIRED',message:'Playback session expired. Start playback again.'};
 await evaluate('dispatchEvent(new Event("focus"))');
 await wait(()=>evaluate('!!document.querySelector(".membership-gate")'));
 assert.equal(await evaluate('document.querySelectorAll(".membership-gate").length'),1);
 assert.equal(await evaluate('!!document.querySelector("video")?.getAttribute("src")'),false);
 assert.equal(await click('a.back-link'),true);await wait(()=>active.size===0);
 // Guests get no VIP media element/URL either; public Free titles still work.
 signedIn=false;renewalDenial=null;const guestRefresh=accountRequests;await evaluate('dispatchEvent(new Event("focus"))');await wait(()=>accountRequests>guestRefresh);
 await new Promise(resolve=>setTimeout(resolve,100));
 const guestMedia=mediaRequests,guestAuthorizations=events.filter(event=>event.type==='authorize').length;
 assert.equal(await click(`a[href="/video/${videos[0].id}"]`),true);await wait(()=>evaluate('!!document.querySelector(".membership-gate")'));
 assert.equal(await evaluate('!!document.querySelector("video")'),false);await new Promise(resolve=>setTimeout(resolve,200));assert.equal(mediaRequests,guestMedia);assert.equal(events.filter(event=>event.type==='authorize').length,guestAuthorizations);
 assert.equal(await click('a.back-link'),true);
 const free={...videos[0],id:randomUUID(),title:'Public Free fixture',accessType:'FREE'};videos.push(free);
 await cdp('Page.navigate',{url:`${origin}/video/${free.id}`});await wait(()=>evaluate('!!document.querySelector("video")'));
 assert.equal(await evaluate('!!document.querySelector(".membership-gate")'),false);
 assert.equal(await click('a.back-link'),true);await wait(()=>active.size===0);
 for(const event of events.filter(event=>event.type==='authorize'))assert.match(event.requestId,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);

 signedIn=true;
 const day={username:'@FixtureDay',displayName:'Day support',hours:'09:00–17:00 EAT',url:'https://t.me/FixtureDay'};
 const evening={username:'@FixtureEvening',displayName:'Evening support',hours:'17:00–21:00 EAT',url:'https://t.me/FixtureEvening'};
 supportContacts=[day,evening];
 const supportLinks=()=>evaluate('[...document.querySelectorAll(".support-options a")].map(a=>({url:a.href,text:a.innerText}))');
 await cdp('Page.navigate',{url:origin+'/me'});
 await wait(async()=>(await supportLinks()).length===2);
 assert.deepEqual((await supportLinks()).map(link=>link.url),[day.url,evening.url]);
 assert.ok((await supportLinks())[1].text.includes(evening.hours));
 supportContacts=[evening];
 await evaluate('dispatchEvent(new Event("focus"))');
 await wait(async()=>(await supportLinks()).length===1);
 assert.equal((await supportLinks())[0].url,evening.url);
 assert.ok((await supportLinks())[0].text.includes('Message support'));
 await cdp('Page.navigate',{url:`${origin}/subscribe?request=${requestReference}`});
 await wait(async()=>(await supportLinks()).length===1);
 const draft=new URL((await supportLinks())[0].url);
 assert.equal(draft.pathname,'/FixtureEvening');
 assert.equal(draft.searchParams.get('text'),supportMessage);
 supportContacts=[];
 await evaluate('dispatchEvent(new Event("focus"))');
 await wait(()=>evaluate('document.body.innerText.includes("Telegram support is currently unavailable.")'));
 assert.deepEqual(await supportLinks(),[]);

 // A mobile viewer can open a card well below the first catalogue page.
 scrollFixture=true;entitled=true;
 videos.push(...Array.from({length:28},(_,n)=>({...videos[1],id:randomUUID(),title:`Scroll fixture ${n}`})));
 await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
 await cdp('Page.navigate',{url:origin+'/browse?sort=longest'});
 await wait(()=>evaluate('!!document.querySelector(".page-browse .video-thumbnail:not(.vip-locked)")'),'signed-in mobile catalogue loads');
 await click('.catalogue-more button');
 const target=`[data-video-card="${videos[27].id}"]`;
 await wait(()=>evaluate(`!!document.querySelector('${target}')`),'Load more displays the card on page two');
 const cardTop=()=>evaluate(`document.querySelector('${target}')?.getBoundingClientRect().top??null`);
 const originalTop=await evaluate(`document.querySelector('${target}').scrollIntoView({block:'center'});document.querySelector('${target}').getBoundingClientRect().top`);
 for(const back of [()=>click('a.back-link'),()=>evaluate('history.back();true')]){
  const beforeDetails=detailRequests;
  await click(`${target} .art-link`);
  await wait(()=>evaluate('!!document.querySelector(".player-frame video")'));
  assert.equal(detailRequests,beforeDetails,'a page-two card starts authorized playback without fetching duplicate details');
  assert.equal(await evaluate('window.scrollY'),0);
  await back();
  await wait(async()=>{const top=await cardTop();return top!==null&&Math.abs(top-originalTop)<3;},'Back restores the page-two card to its old viewport position');
  assert.equal(await activeSort(),'Longest');
  assert.ok(await evaluate('window.scrollY>1000'));
 }

 await cdp('Page.navigate',{url:origin+'/?period=week'});
 const rail='.trending-section .rail';
 const rankedCard=`${rail} [data-video-card="${videos[4].id}"]`;
 // The previous page can still contain this same card while Chrome navigates.
 await wait(()=>evaluate(`(()=>{
  const card=document.querySelector('${rankedCard}');
  if(location.search!=='?period=week'||!card)return false;
  card.scrollIntoView({block:'center',inline:'start'});
  return true;
 })()`),'weekly Trending card is ready');
 const railOffset=()=>evaluate(`document.querySelector('${rail}')?.scrollLeft??0`);
 await wait(async()=>await railOffset()>500);
 const originalLeft=await railOffset();
 await click(`${rankedCard} .play-overlay`);
 await wait(()=>evaluate('!!document.querySelector(".player-frame")'));
 await click('a.back-link');
 await wait(async()=>Math.abs(await railOffset()-originalLeft)<3,'Back restores the Trending rail position');
 assert.equal(await evaluate('location.search'),'?period=week');

 sourceWait={videoId:videos[4].id};
 const beforeRetry=mediaRequests;
 await click(`${rankedCard} .art-link`);
 await wait(()=>evaluate('document.querySelector(".player-loading")?.textContent.includes("Reconnecting")'),'source wait is visible');
 assert.equal(active.size,0);
 assert.equal(mediaRequests,beforeRetry);
 await wait(()=>evaluate('!!document.querySelector("video")'),'automatic authorization retry');
 assert.ok(sourceWait.elapsed>=1900);
 assert.equal(sourceWait.retryId,sourceWait.requestId);
 assert.equal(active.size,1);
 await click('a.back-link');
 await wait(()=>active.size===0);
});
