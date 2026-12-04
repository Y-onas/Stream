import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createAPI} from '../services/api/src/server.mjs';

test('a canceled opening check releases a lease committed late; canceled renewals keep existing leases',async t=>{
 for(const active of [false,true]){
  let entered,complete;const started=new Promise(resolve=>{entered=resolve;}),pendingCommit=new Promise(resolve=>{complete=resolve;}),released=[];
  const handler=createAPI({streamOrigin:'http://unused.test',streamToken:'s'.repeat(40),gatewayToken:'g'.repeat(40),application:{close(){},playback:{introspect:async()=>{entered();await pendingCommit;return {key:'fixture',videoId:sessionId,leaseUntil:Date.now()+60000};},capacity:{release:async id=>released.push(id)}}},thumbnails:{close(){}}});
  const server=http.createServer(handler);let disconnected;const closed=new Promise(resolve=>{disconnected=resolve;});server.on('request',(req,res)=>res.once('close',disconnected));server.listen(0,'127.0.0.1');await once(server,'listening');
  const abort=new AbortController(),request=fetch(`http://127.0.0.1:${server.address().port}/internal/playback/check`,{method:'POST',headers:{Authorization:'Bearer '+'s'.repeat(40),'Content-Type':'application/json'},body:JSON.stringify({grant:'fixture',reservationId:sessionId,active}),signal:abort.signal}).catch(()=>null);
  try{await started;abort.abort();await closed;complete();await request;await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(released,active?[]:[sessionId]);}
  finally{complete();server.closeAllConnections();server.close();await handler.close();}
 }
});
const streamToken='s'.repeat(40),gatewayToken='g'.repeat(40),videoId='01234567-1234-4234-8234-012345678901',sessionId='01234567-1234-4234-8234-012345678902';

test('sslip.io preview serves the signed-out catalogue and denies protected routes',async t=>{
 const handled=[];
 const application={close(){},handle(req,res,url){
  handled.push(url.pathname);
  assert.equal(req.headers.cookie,undefined);
  assert.equal(req.headers.authorization,undefined);
  res.end('catalogue');return true;
 }};
 const handler=createAPI({streamOrigin:'http://unused.test',streamToken,gatewayToken,publicOrigin:'https://hub.192.0.2.1.sslip.io',production:true,sslipPreview:true,application,thumbnails:{close(){}}});
 const server=http.createServer(handler).listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{server.closeAllConnections();server.close();await handler.close();});
 const root=`http://127.0.0.1:${server.address().port}`,headers={'x-gateway-token':gatewayToken,origin:'http://hub.192.0.2.1.sslip.io',cookie:'hh_session=fixture',authorization:'Bearer fixture'};
 assert.equal((await fetch(root+'/api/videos')).status,401);
 assert.equal(await (await fetch(root+'/api/videos',{headers})).text(),'catalogue');
 assert.deepEqual(await (await fetch(root+'/api/auth/me',{headers})).json(),{user:null,csrfToken:null,membership:null,sslipPreview:true});
 for(const [method,path] of [['POST','/api/auth/login'],['POST','/api/auth/register'],['POST','/api/playback/authorize'],['HEAD',`/api/playback/${sessionId}/stream`],['GET',`/api/playback/${sessionId}/stream`],['GET','/api/admin/config'],['GET','/api/me/library'],['POST','/api/subscription-requests'],['POST','/api/videos']]){
  const response=await fetch(root+path,{method,headers});
  assert.equal(response.status,403,`${method} ${path}`);
  await response.text();
 }
 assert.deepEqual(handled,['/api/videos']);
});

test('a canceled discovery acquisition releases a reservation that commits after the first cleanup',async()=>{
 let entered,commit,disconnected;const started=new Promise(resolve=>{entered=resolve;}),pending=new Promise(resolve=>{commit=resolve;}),closed=new Promise(resolve=>{disconnected=resolve;});
 let leased=false;const releases=[];
 const capacity={discovery:async()=>{entered();await pending;leased=true;return {leaseUntil:Date.now()+30000};},release:async id=>{releases.push(id);leased=false;return {released:true};}};
 const handler=createAPI({streamOrigin:'http://unused.test',streamToken,gatewayToken,application:{close(){},playback:{capacity}},thumbnails:{close(){}}}),server=http.createServer(handler);
 server.on('request',(req,res)=>{if(req.url.endsWith('/work'))res.once('close',disconnected);});server.listen(0,'127.0.0.1');await once(server,'listening');
 const abort=new AbortController(),origin=`http://127.0.0.1:${server.address().port}`,headers={Authorization:'Bearer '+streamToken,'Content-Type':'application/json'},data=JSON.stringify({reservationId:sessionId});
 const request=fetch(origin+'/internal/playback/work',{method:'POST',headers,body:data,signal:abort.signal}).catch(()=>null);
 try{
  await started;abort.abort();await closed;
  const cleanup=await fetch(origin+'/internal/playback/release',{method:'POST',headers,body:data});assert.equal(cleanup.status,200);await cleanup.json();
  commit();await request;await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(releases,[sessionId,sessionId]);assert.equal(leased,false);
 }finally{commit();server.closeAllConnections();server.close();await handler.close();}
});

test('open media bodies do not consume the short API request admission counter',{timeout:15000},async t=>{
 // A deterministic counter regression with tiny synthetic bodies. No real
 // source, database, throughput benchmark or production service is involved.
 const application={config:{},close(){},handle:async(req,res)=>{res.end('{}');return true;},playback:{stream:async()=>({grant:'fixture',videoId})}};
 const fetcher=async(url,{signal})=>new Response(new ReadableStream({start(controller){
  controller.enqueue(new Uint8Array([1]));signal.addEventListener('abort',()=>controller.error(signal.reason),{once:true});
 }}),{headers:{'Content-Length':'2','Content-Type':'video/mp4'}});
 const handler=createAPI({streamOrigin:'http://synthetic.test',streamToken,gatewayToken,application,fetcher,thumbnails:{close(){}}});
 const server=http.createServer(handler);server.listen(0,'127.0.0.1');await once(server,'listening');
 const bodies=[];t.after(async()=>{await Promise.allSettled(bodies.map(reader=>reader.cancel()));server.closeAllConnections();server.close();await handler.close();});
 const get=route=>fetch(`http://127.0.0.1:${server.address().port}`+route,{headers:{'X-Gateway-Token':gatewayToken}});
 for(let i=0;i<33;i++){const response=await get(`/api/playback/${sessionId}/stream`);assert.equal(response.status,200);const reader=response.body.getReader();bodies.push(reader);assert.equal((await reader.read()).value[0],1);}
 const response=await get('/api/videos');assert.equal(response.status,200);await response.text();
});

test('HTTP gateway preserves ranges only after playback authorization and fails closed without application storage',async t=>{
 let items=[{id:videoId,title:'Phone recording',filename:'phone.mov',uploadedAt:'2026-10-30',sizeBytes:1000,accessType:'FREE'}],ready=true;
 const go=http.createServer((req,res)=>{assert.equal(req.headers.authorization,`Bearer ${streamToken}`);if(req.url==='/readyz'){res.writeHead(ready?200:503);return res.end('{}');}assert.equal(req.url,`/internal/videos/${videoId}/stream`);assert.equal(req.headers['x-playback-grant'],'fixture-signed-grant');assert.equal(req.headers.range,'bytes=100-199');res.writeHead(206,{'Content-Length':'100','Content-Range':'bytes 100-199/1000','Content-Type':'video/quicktime'});res.end(Buffer.alloc(100,7));});go.listen(0,'127.0.0.1');await once(go,'listening');t.after(()=>{go.closeAllConnections();go.close();});
 // Grant cryptography and database policy are tested separately against real Go.
 const application={config:{},health:async()=>true,handle:async(req,res,url)=>{if(url.pathname!=='/api/videos')return false;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({items,source:'postgresql'}));return true;},playback:{stream:async(req,res,id)=>{if(id!==sessionId||req.headers.cookie!=='hh_playback=fixture-signed-grant')throw Object.assign(Error('Unauthorized'),{status:401});return{grant:'fixture-signed-grant',videoId};}}};
 const api=http.createServer(createAPI({streamOrigin:`http://127.0.0.1:${go.address().port}`,streamToken,gatewayToken,application}));api.listen(0,'127.0.0.1');await once(api,'listening');t.after(()=>{api.closeAllConnections();api.close();});const root=`http://127.0.0.1:${api.address().port}`;
 const get=(route,headers={})=>fetch(root+route,{headers:{'x-gateway-token':gatewayToken,...headers}});
 assert.equal((await fetch(root+'/api/videos')).status,401);
 let data=await(await get('/api/videos')).json();assert.equal(data.items.length,1);assert.equal(data.source,'postgresql');
 items=[...items,{id:sessionId,title:'Android recording',filename:'android.webm',sizeBytes:300}];data=await(await get('/api/videos')).json();assert.equal(data.items.length,2);
 const range=await get(`/api/playback/${sessionId}/stream`,{Cookie:'hh_playback=fixture-signed-grant',Range:'bytes=100-199'});assert.equal(range.status,206);assert.equal(range.headers.get('content-range'),'bytes 100-199/1000');assert.deepEqual(new Uint8Array(await range.arrayBuffer()),new Uint8Array(100).fill(7));
 assert.equal((await get(`/api/videos/${videoId}/stream`)).status,401);assert.equal((await get(`/api/playback/${sessionId}/stream`)).status,401);
 ready=false;assert.equal((await fetch(root+'/healthz')).status,503);
 const unavailable=http.createServer(createAPI({streamOrigin:`http://127.0.0.1:${go.address().port}`,streamToken,gatewayToken}));unavailable.listen(0,'127.0.0.1');await once(unavailable,'listening');t.after(()=>{unavailable.closeAllConnections();unavailable.close();});
 assert.equal((await fetch(`http://127.0.0.1:${unavailable.address().port}/api/videos`,{headers:{'x-gateway-token':gatewayToken}})).status,503);
});
