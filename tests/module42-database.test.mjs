import {scenarioClientFactory,testPlaybackConfig} from './helpers/playback-database.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import http from 'node:http';
import {once} from 'node:events';
import pg from 'pg';
import '../services/api/src/config.mjs';
import {createDatabase} from '../services/api/src/database.mjs';
import {migrationDatabaseUrl} from '../services/api/src/config.mjs';
import {createApplication} from '../services/api/src/application.mjs';
import {createAPI} from '../services/api/src/server.mjs';
import {createAdminAuth} from '../services/api/src/admin-auth.mjs';
import {bootstrapAdministration} from '../services/api/src/settings.mjs';
import {seedPlans} from '../services/api/prisma/seed.mjs';
import {importCatalogue} from '../services/api/src/catalogue-sync.mjs';
import {addMonths} from '../services/api/src/domain.mjs';
test('Module 4.2 database-authorized administrators and complete platform management',{skip:process.env.RUN_DB_TESTS!=='1',timeout:360000},async t=>{
 const connection={connectionString:migrationDatabaseUrl(process.env.DATA_BASE_URL,process.env.DATA_BASE_DIRECT_URL),connectionTimeoutMillis:10000};async function withControl(run){const client=new pg.Client(connection);client.on('error',()=>{});await client.connect();try{return await run(client);}finally{await client.end();}}
 const schema=`hh42_test_${randomBytes(8).toString('hex')}`,control=new pg.Client(connection);control.on('error',()=>{});await control.connect();await control.query(`CREATE SCHEMA "${schema}"`);let db;const servers=[];
 t.after(async()=>{for(const s of servers){s.closeAllConnections();s.close();}await db?.$disconnect();await withControl(client=>client.query(`DROP SCHEMA "${schema}" CASCADE`));await control.end();});
 for(const entry of (await readdir('services/api/prisma/migrations',{withFileTypes:true})).filter(e=>e.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name))){const sql=await readFile(`services/api/prisma/migrations/${entry.name}/migration.sql`,'utf8');await control.query(sql.replace('BEGIN;',`BEGIN; SET LOCAL search_path="${schema}";`));}
 await control.end();
 db=createDatabase(process.env.DATA_BASE_URL,{schema});await seedPlans(db,'ETB');let clock=new Date(Date.now()+60000);
 const config={...testPlaybackConfig(),bootstrapEmail:'OWNER@example.test',bootstrapName:'Initial owner',currency:'ETB',supportUsername:'',timezone:'Africa/Nairobi',adminOrigin:'http://admin.test',clerkSecretKey:'test-only',clerkPublishableKey:''};
 assert.equal((await bootstrapAdministration(db,config)).created,true);assert.equal((await bootstrapAdministration(db,{...config,bootstrapEmail:'someoneelse@example.test'})).created,false);assert.equal(await db.administrator.count(),1);
 const owner=await db.administrator.findUnique({where:{email:'owner@example.test'}});assert.equal(owner.role,'OWNER');
 const tokens={owner:{sub:'clerk_owner',email:'owner@example.test'},staff:{sub:'clerk_staff',email:'staff@example.test'},outsider:{sub:'clerk_outsider',email:'outsider@example.test'}};
 const adminAuth=createAdminAuth(config,{db,verify:async value=>{if(!tokens[value])throw Error();return {...tokens[value],sid:'sess_'+tokens[value].sub};},getSession:async id=>({id,userId:id.slice(5),status:'active',expireAt:Date.now()+3600000}),getUser:async id=>{const u=Object.values(tokens).find(v=>v.sub===id);return{emailAddresses:[{emailAddress:u.email,verification:{status:'verified'}}],externalAccounts:[{provider:'oauth_google',emailAddress:u.email,verification:{status:'verified'}}]};}});
 const items=[{id:'channel-42-1',title:'Real metadata fixture',filename:'one.mp4',sizeBytes:1000,mimeType:'video/mp4',uploadedAt:new Date(clock-86400000).toISOString(),durationSeconds:120},{id:'channel-42-2',title:'Longer fixture',filename:'two.mkv',sizeBytes:2000,mimeType:'video/x-matroska',uploadedAt:new Date(clock-86400000).toISOString(),durationSeconds:1200}];await importCatalogue(db,{items,sync:{initialComplete:true}});let mediaReads=0;
 const go=http.createServer((req,res)=>{if(req.url==='/internal/catalogue'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({items}));}if(req.url==='/readyz')return res.end('{}');mediaReads++;res.writeHead(206,{'Content-Type':'video/mp4','Content-Length':'4','Content-Range':'bytes 0-3/1000'});res.end(Buffer.alloc(4));});go.listen(0,'127.0.0.1');await once(go,'listening');servers.push(go);
 await db.video.updateMany({data:{accessType:'FREE'}});
 const app=createApplication({db,config,adminAuth,now:()=>new Date(clock)}),handler=createAPI({streamOrigin:`http://127.0.0.1:${go.address().port}`,streamToken:'s'.repeat(40),gatewayToken:'g'.repeat(40),publicOrigin:'http://viewer.test',application:app,thumbnails:{get:()=>({status:'unavailable'}),close(){}}});const server=http.createServer(handler);server.listen(0,'127.0.0.1');await once(server,'listening');servers.push(server);const origin=`http://127.0.0.1:${server.address().port}`;
 const client=await scenarioClientFactory(db,origin);
 const admin=client('owner'),staff=client('staff'),visitor=client(),buyer=client();
 assert.equal((await client('outsider').call('/api/admin/me')).status,403);assert.equal((await admin.call('/api/admin/me')).body.id,owner.id);
 const staffRecord=await admin.call('/api/admin/administrators',{method:'POST',data:{email:'STAFF@example.test',name:'Staff',role:'ADMIN',status:'ACTIVE',reason:'Isolated staff approval'}});assert.equal(staffRecord.status,201);assert.equal((await staff.call('/api/admin/me')).body.id,staffRecord.body.id);assert.equal((await staff.call('/api/admin/settings')).status,403);assert.equal((await staff.call('/api/admin/administrators')).status,403);
 assert.equal((await admin.call(`/api/admin/administrators/${owner.id}`,{method:'POST',data:{name:owner.name,role:'ADMIN',status:'ACTIVE',version:0,reason:'Cannot remove last owner'}})).status,409);
 const videoId=items[0].id;let video=(await admin.call(`/api/admin/videos/${videoId}`)).body;
 async function editVideo(change){const result=await admin.call(`/api/admin/videos/${videoId}`,{method:'POST',data:{version:video.version,title:video.titleOverride,description:video.descriptionOverride,published:video.published,unavailable:video.adminUnavailable,reason:'Isolated video management',...change}});assert.equal(result.status,200);video=result.body;return result;}
 await editVideo({title:'Edited display title',description:'Edited description',published:false});assert.equal((await visitor.call('/api/videos')).body.total,1);assert.equal((await visitor.call(`/api/videos/${videoId}`)).status,404);assert.equal((await visitor.call(`/api/videos/${videoId}/stream`)).status,404);assert.equal((await visitor.call(`/api/videos/${videoId}/thumbnail`)).status,404);assert.equal(mediaReads,0);
 await importCatalogue(db,{items,sync:{initialComplete:true}});assert.equal((await admin.call(`/api/admin/videos/${videoId}`)).body.title,'Edited display title');assert.equal((await admin.call(`/api/admin/videos/${videoId}`)).body.published,false);await editVideo({published:true});assert.equal((await visitor.call(`/api/videos/${videoId}`)).body.title,'Edited display title');assert.equal((await visitor.call(`/api/videos/${videoId}/stream`)).status,206);
 await editVideo({unavailable:true});await importCatalogue(db,{items,sync:{initialComplete:true}});assert.equal((await visitor.call(`/api/videos/${videoId}/stream`)).status,404);await editVideo({unavailable:false});
 const creds={username:'ManagementBuyer',password:'Isolated management test password'};assert.equal((await buyer.call('/api/auth/register',{method:'POST',data:creds})).status,201);const user=(await buyer.call('/api/auth/me')).body.user;
 assert.equal((await admin.call(`/api/admin/users/${user.id}/status`,{method:'POST',data:{status:'SUSPENDED',version:0,note:'Isolated suspension reason'}})).status,200);const detail=(await admin.call(`/api/admin/users/${user.id}`)).body;assert.equal(detail.suspensionReason,'Isolated suspension reason');assert.equal('passwordHash' in detail,false);assert.equal('sessions' in detail,false);assert.equal((await buyer.call('/api/me/library')).status,401);
 assert.equal((await admin.call(`/api/admin/users/${user.id}/status`,{method:'POST',data:{status:'ACTIVE',version:1,note:'Isolated restoration'}})).status,200);assert.equal((await buyer.call('/api/auth/login',{method:'POST',data:creds})).status,200);
 const activation={userId:user.id,planId:'monthly',operationKey:randomUUID(),reason:'Manual test grant, no customer payment'};let membership=(await admin.call('/api/admin/memberships',{method:'POST',data:activation})).body.membership;assert.equal(membership.source,'MANUAL');assert.equal(membership.requestId,null);assert.equal((await admin.call('/api/admin/memberships',{method:'POST',data:activation})).body.membership.id,membership.id);
 const extend={action:'extend',months:2,version:0,operationKey:randomUUID(),reason:'Manual test extension'};const extended=await admin.call(`/api/admin/memberships/${membership.id}/change`,{method:'POST',data:extend});assert.equal(extended.status,200);assert.equal(extended.body.membership.expiresAt,addMonths(membership.expiresAt,2).toISOString());assert.equal((await admin.call(`/api/admin/memberships/${membership.id}/change`,{method:'POST',data:extend})).body.alreadyApplied,true);
 const changed=await admin.call(`/api/admin/memberships/${membership.id}/change`,{method:'POST',data:{action:'change-plan',planId:'yearly',version:1,operationKey:randomUUID(),reason:'Manual package change test'}});assert.equal(changed.status,200);assert.notEqual(changed.body.membership.id,membership.id);assert.equal((await db.membership.findUnique({where:{id:membership.id}})).revokedAt.toISOString(),clock.toISOString());membership=changed.body.membership;
 await admin.call(`/api/admin/memberships/${membership.id}/revoke`,{method:'POST',data:{note:'Test manual revocation'}});assert.equal((await buyer.call('/api/me/membership')).body.current,null);
 const request=(await buyer.call('/api/subscription-requests',{method:'POST',data:{planId:'yearly'}})).body;assert.equal((await admin.call(`/api/admin/subscription-requests/${request.id}`,{method:'POST',data:{action:'approve',version:0,manualPaymentConfirmed:true,note:'Isolated manual proof, no actual payment'}})).status,200);
 const planResponse=await admin.call('/api/admin/plans');assert.equal(planResponse.status,200,JSON.stringify(planResponse.body));let plan=planResponse.body.items.find(p=>p.id==='yearly');assert.equal((await admin.call('/api/admin/plans/yearly',{method:'POST',data:{...plan,name:'Updated yearly',priceMinor:310000,durationMonths:12,reason:'Test package update'}})).status,200);assert.equal((await buyer.call(`/api/subscription-requests/${request.reference}`)).body.amountMinor,299000);assert.equal((await buyer.call('/api/me/membership')).body.current.planName,'Yearly');
 const comment=(await buyer.call(`/api/videos/${videoId}/comments`,{method:'POST',data:{body:'Original comment text'}})).body;assert.ok(comment.id);const commentList=await visitor.call(`/api/videos/${videoId}/comments`);assert.equal(commentList.status,200,JSON.stringify(commentList.body));assert.equal(commentList.body.items.length,1);
 async function moderate(action,version,extra={}){return admin.call(`/api/admin/comments/${comment.id}`,{method:'POST',data:{action,version,reason:'Isolated moderation test',...extra}});}
 assert.equal((await moderate('hide',0)).status,200);assert.equal((await visitor.call(`/api/videos/${videoId}/comments`)).body.items.length,0);assert.equal((await moderate('restore',1)).status,200);assert.equal((await visitor.call(`/api/videos/${videoId}/comments`)).body.items[0].body,'Original comment text');assert.equal((await moderate('delete',2)).status,400);assert.equal((await moderate('delete',2,{confirmDelete:true})).status,200);assert.equal((await moderate('restore',3)).status,409);assert.equal((await db.comment.findUnique({where:{id:comment.id}})).body,'Original comment text');
 let settings=(await admin.call('/api/admin/settings')).body;
 async function saveSettings(values){const result=await admin.call('/api/admin/settings',{method:'POST',data:{...settings,supportUsername:settings.supportUsername||'',supportDisplayName:settings.supportDisplayName||'',reason:'Isolated platform configuration',...values}});assert.equal(result.status,200);settings=result.body;return result;}
 await saveSettings({supportUsername:'https://t.me/example_human',registrationOpen:false});assert.equal((await visitor.call('/api/config')).body.supportUrl,'https://t.me/example_human');assert.equal((await visitor.call('/api/auth/register',{method:'POST',data:{username:'BlockedRegistration',password:creds.password}})).status,403);await saveSettings({registrationOpen:true,maintenanceMode:true});assert.equal((await visitor.call('/api/videos')).status,503);assert.equal((await visitor.call(`/api/videos/${videoId}/stream`)).status,503);assert.equal((await admin.call('/api/admin/me')).status,200);await saveSettings({maintenanceMode:false,streamingAccess:'MEMBERS'});await editVideo({accessType:'VIP'});assert.equal((await visitor.call(`/api/videos/${videoId}/stream`)).status,401);assert.equal((await buyer.call(`/api/videos/${videoId}/stream`)).status,206);const paidMembership=(await buyer.call('/api/me/membership')).body.current;await admin.call(`/api/admin/memberships/${paidMembership.id}/revoke`,{method:'POST',data:{note:'Test member access revocation'}});assert.equal((await buyer.call(`/api/videos/${videoId}/stream`)).status,403);await saveSettings({streamingAccess:'SIGNED_IN'});assert.equal((await buyer.call(`/api/videos/${videoId}/stream`)).status,403);assert.equal((await visitor.call(`/api/videos/${videoId}/stream`)).status,401);await saveSettings({streamingAccess:'PUBLIC'});await editVideo({accessType:'FREE'});assert.equal((await visitor.call(`/api/videos/${videoId}/stream`)).status,206);await admin.call('/api/admin/memberships',{method:'POST',data:{...activation,operationKey:randomUUID(),reason:'Manual reactivation for analytics test'}});
 await editVideo({accessType:'VIP'});
 const ticket=(await buyer.call(`/api/videos/${videoId}/playback`,{method:'POST',data:{position:0}})).body;for(let i=1;i<=6;i++){clock=new Date(+clock+5000);assert.equal((await buyer.call(`/api/playback/${ticket.id}/heartbeat`,{method:'POST',data:{sequence:i,position:i*5,playing:true,seeking:false}})).status,200);}assert.equal(await db.videoView.count(),1);
 const report=await admin.call('/api/admin/analytics?preset=all');assert.equal(report.status,200,JSON.stringify(report.body));assert.equal(report.body.users.total,await db.user.count());assert.equal(report.body.views.total,1);assert.equal(report.body.views.selected,1);assert.equal(report.body.views.signedInViewers,1);assert.equal(report.body.series.reduce((n,v)=>n+v.activeUsers,0),1);assert.equal(report.body.series.reduce((n,v)=>n+v.views,0),1);assert.equal(report.body.topVideos[0].id,videoId);assert.equal(report.body.requests.approved,1);assert.equal(report.body.memberships.active,1);assert.equal(report.body.longest[0].id,'channel-42-2');assert.equal((await admin.call('/api/admin/analytics?preset=custom&from=2026-02-31&to=2026-03-01')).status,400);
 for(const preset of ['today','7d','30d','90d']){const selected=await admin.call(`/api/admin/analytics?preset=${preset}`);assert.equal(selected.status,200);assert.equal(selected.body.views.selected,1);}
 const localDay=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Nairobi'}).format(clock);const custom=await admin.call(`/api/admin/analytics?preset=custom&from=${localDay}&to=${localDay}`);assert.equal(custom.status,200);assert.equal(custom.body.views.selected,1);assert.equal(custom.body.range.timezone,'Africa/Nairobi');
 const audit=(await admin.call(`/api/admin/audit-logs?action=VIDEO_HIDDEN&adminId=${owner.id}`)).body;assert.equal(audit.total,1);assert.equal(audit.items[0].targetId,videoId);assert.ok(await db.adminAuditLog.count({where:{action:'MEMBERSHIP_EXTENDED'}}));
 await withControl(async client=>{await assert.rejects(client.query(`UPDATE "${schema}".hh_admin_audit_logs SET note='cannot change'`),/append-only/);await assert.rejects(client.query(`DELETE FROM "${schema}".hh_admin_audit_logs`),/append-only/);});
 assert.equal((await admin.call(`/api/admin/administrators/${staffRecord.body.id}`,{method:'POST',data:{name:'Staff',role:'ADMIN',status:'DISABLED',version:0,reason:'Isolated administrator revocation'}})).status,200);assert.equal((await staff.call('/api/admin/me')).status,403);assert.equal(await db.administrator.count(),2);
 const current=await db.membership.findFirst({where:{userId:user.id,revokedAt:null,expiresAt:{gt:clock}}});const race=await Promise.all([admin.call(`/api/admin/memberships/${current.id}/change`,{method:'POST',data:{action:'extend',months:1,version:current.version,operationKey:randomUUID(),reason:'Concurrent extension test'}}),admin.call(`/api/admin/memberships/${current.id}/revoke`,{method:'POST',data:{version:current.version,note:'Concurrent revocation test'}})]);assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
 await t.test('saved timezone changes align trending, overview and analytics across calendar and DST boundaries',async()=>{
  const originalClock=clock,originalTimezone=settings.timezone,view=await db.videoView.findFirst();
  try{
   for(const [at,qualifiedAt,nairobi] of [
    ['2028-05-01T01:00:00Z','2028-04-30T20:00:00Z',[0,0,0]],
    ['2028-05-02T01:00:00Z','2028-05-01T20:00:00Z',[0,1,1]],
    ['2028-03-13T01:00:00Z','2028-03-12T08:30:00Z',[0,0,1]],
   ]){
    clock=new Date(at);await db.videoView.update({where:{id:view.id},data:{qualifiedAt:new Date(qualifiedAt)}});
    for(const [timezone,expected] of [['America/Los_Angeles',[1,1,1]],['Africa/Nairobi',nairobi]]){
     await saveSettings({timezone});
     const overview=await admin.call('/api/admin/overview'),analytics=await admin.call('/api/admin/analytics?preset=today');
     assert.equal(overview.status,200);assert.equal(analytics.status,200);assert.equal(overview.body.timezone,timezone);assert.equal(analytics.body.range.timezone,timezone);
     assert.deepEqual([overview.body.viewsToday,overview.body.viewsThisWeek,overview.body.viewsThisMonth],expected,`${at} ${timezone}`);
     assert.deepEqual([analytics.body.views.today,analytics.body.views.week,analytics.body.views.month],expected);
     for(const [index,period] of ['day','week','month'].entries()){
      const result=await visitor.call(`/api/trending?period=${period}`);assert.equal(result.status,200);
      assert.deepEqual(result.body.items.map(v=>v.id),expected[index]?[videoId]:[],`${at} ${timezone} ${period}`);
     }
    }
   }
  }finally{clock=originalClock;await db.videoView.update({where:{id:view.id},data:{qualifiedAt:view.qualifiedAt}});await saveSettings({timezone:originalTimezone});}
 });
 await t.test('owner-managed contacts control profile and subscription choices',async()=>{
  const endpoint='/api/admin/settings/support-contacts',reason='Review support contact availability';
  const start=(await admin.call('/api/admin/settings')).body;
  assert.deepEqual(start.supportContacts.map(contact=>contact.username),['example_human']);
  const first={username:'@example_human',displayName:'Day support',hours:'09:00–17:00 EAT',active:true};
  const second={username:'https://t.me/EveningSupport',displayName:'Evening support',hours:'17:00–21:00 EAT',active:true};
  const third={username:'BackupSupport',displayName:'Backup',active:false};
  const data={version:start.version,contacts:[first,second,third],reason};
  assert.equal((await staff.call(endpoint,{method:'POST',data})).status,403);
  assert.equal((await admin.call(endpoint,{method:'POST',data:{...data,contacts:[first,{...first,username:'EXAMPLE_HUMAN'}]}})).status,400);
  const saved=await admin.call(endpoint,{method:'POST',data});assert.equal(saved.status,200,JSON.stringify(saved.body));
  assert.equal((await admin.call(endpoint,{method:'POST',data})).status,409);
  assert.equal((await admin.call('/api/admin/settings')).body.supportContacts.length,3);
  const publicConfig=(await visitor.call('/api/config')).body;
  assert.deepEqual(publicConfig.supportContacts.map(c=>[c.username,c.hours]),[['@example_human',first.hours],['@EveningSupport',second.hours]]);
  const draft=(await buyer.call(`/api/subscription-requests/${request.reference}`)).body.handoff;
  assert.deepEqual(draft.contacts.map(c=>new URL(c.url).pathname),['/example_human','/EveningSupport']);
  assert.ok(draft.contacts.every(c=>new URL(c.url).searchParams.get('text')===draft.message));
  const narrowed=await admin.call(endpoint,{method:'POST',data:{version:saved.body.version,contacts:[{...first,active:false},second,third],reason}});
  assert.equal(narrowed.status,200);
  assert.deepEqual((await visitor.call('/api/config')).body.supportContacts.map(c=>c.username),['@EveningSupport']);
  assert.equal((await buyer.call('/api/me/membership')).body.requests.find(r=>r.id===request.id).handoff.contacts.length,1);
  const paused=await admin.call(endpoint,{method:'POST',data:{version:narrowed.body.version,contacts:[],reason}});
  assert.equal(paused.status,200);assert.deepEqual((await visitor.call('/api/config')).body.supportContacts,[]);
  assert.equal((await buyer.call(`/api/subscription-requests/${request.reference}`)).body.handoff.url,null);
  assert.equal(await db.adminAuditLog.count({where:{action:'TELEGRAM_SUPPORT_CHANGED',note:reason}}),3);
 });
 console.log(JSON.stringify({event:'module42_acceptance_passed',isolatedSchema:true,realGoogleLogin:false,realPayments:false,appendOnlyAudit:true}));
});
