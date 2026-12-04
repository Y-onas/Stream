import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createApplication} from '../services/api/src/application.mjs';
import {createAPI} from '../services/api/src/server.mjs';
import {HttpError,hash} from '../services/api/src/domain.mjs';
import {bootstrapAdministration} from '../services/api/src/settings.mjs';
import {seedPlans} from '../services/api/prisma/seed.mjs';
import {isolatedDatabase,httpClient,testPlaybackConfig} from './helpers/playback-database.mjs';

test('sslip.io full test supports account, membership and signed playback over HTTP',{skip:process.env.RUN_DB_TESTS!=='1',timeout:90000},async t=>{
 const db=await isolatedDatabase(t,'hh_sslip_test');
 const publicOrigin='http://hub.192.0.2.1.sslip.io';
 const config={...testPlaybackConfig(),publicOrigin,adminOrigin:publicOrigin,sslipFullTest:true,timezone:'Africa/Nairobi',currency:'ETB',bootstrapEmail:'owner@example.test'};
 await seedPlans(db,'ETB');
 await bootstrapAdministration(db,config);
 const owner=await db.administrator.findUnique({where:{email:config.bootstrapEmail}});
 const video=await db.video.create({data:{id:'sslip-fixture',title:'SSLIP fixture',filename:'fixture.mp4',mimeType:'video/mp4',sizeBytes:1024n,uploadedAt:new Date()}});
 const app=createApplication({db,config,production:true,adminAuth:async req=>{
  if(req.headers.authorization!=='Bearer test-owner')throw new HttpError(401,'Sign in to the administrator application.');
  return owner;
 }});
 const handler=createAPI({application:app,production:true,publicOrigin,gatewayToken:'g'.repeat(40),streamToken:'s'.repeat(40),streamOrigin:'http://go-fixture.invalid',thumbnails:{close(){}},fetcher:async (url,{headers})=>{
  assert.equal(url.pathname,`/internal/videos/${video.publicId}/stream`);
  assert.equal(headers.range,'bytes=0-0');
  const grant=await app.playback.grants.verify(headers['X-Playback-Grant']);
  assert.equal(grant.vid,video.publicId);
  return new Response(new Uint8Array([7]),{status:206,headers:{'Content-Type':'video/mp4','Content-Range':'bytes 0-0/1024'}});
 }});
 const server=http.createServer(handler).listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{server.closeAllConnections();server.close();await handler.close();});
 const origin=`http://127.0.0.1:${server.address().port}`,buyer=httpClient(origin),admin=httpClient(origin,{admin:true});
 const call=(client,path,{headers={},...options}={})=>client.call(path,{...options,headers:{Origin:publicOrigin,...headers}});
 const register=await call(buyer,'/api/auth/register',{method:'POST',data:{username:'VpsTestBuyer',password:'Disposable HTTP test password'}});
 assert.equal(register.status,201);
 assert.match(register.headers.getSetCookie()[0],/HttpOnly/);
 assert.doesNotMatch(register.headers.getSetCookie()[0],/; Secure/);
 assert.equal(await db.userSession.findUnique({where:{tokenHash:hash(buyer.cookie('hh_session'))}}),null,'An HTTP test token cannot authenticate in normal mode.');
 assert.equal((await call(buyer,'/api/auth/me')).body.user.id,register.body.user.id);
 assert.equal((await call(buyer,'/api/subscription-requests',{method:'POST',headers:{Origin:'http://elsewhere.invalid'},data:{planId:'monthly'}})).status,403);
 assert.equal((await call(buyer,'/api/admin/users')).status,401);

 const authorize=()=>call(buyer,'/api/playback/authorize',{method:'POST',data:{videoId:video.publicId}});
 assert.equal((await authorize()).body.code,'MEMBERSHIP_REQUIRED');
 const request=await call(buyer,'/api/subscription-requests',{method:'POST',data:{planId:'monthly'}});
 assert.equal(request.status,201);
 const approved=await call(admin,`/api/admin/subscription-requests/${request.body.id}`,{method:'POST',data:{action:'approve',version:0,manualPaymentConfirmed:true,note:'Disposable test with no payment'}});
 assert.equal(approved.status,200);
 const playback=await authorize();
 assert.equal(playback.status,201);
 assert.ok(playback.headers.getSetCookie().some(value=>value.startsWith('hh_playback=')&&value.includes('HttpOnly')));
 assert.ok(playback.headers.getSetCookie().every(value=>!value.includes('; Secure')));
 const range=await call(buyer,playback.body.streamUrl,{headers:{Range:'bytes=0-0'}});
 assert.equal(range.status,206);
 assert.deepEqual(range.body,Buffer.from([7]));
 assert.equal((await authorize()).status,201);
 assert.equal((await authorize()).body.code,'VIP_STREAM_LIMIT');
});
