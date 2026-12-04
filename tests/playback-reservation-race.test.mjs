import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createApplication} from '../services/api/src/application.mjs';
import {createDatabase} from '../services/api/src/database.mjs';
import {createPlaybackCapacity} from '../services/api/src/playback-capacity.mjs';
import {hash,hashPassword} from '../services/api/src/domain.mjs';
import {seedPlans} from '../services/api/prisma/seed.mjs';
import {isolatedDatabase} from './helpers/playback-database.mjs';

function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
const result=promise=>promise.then(value=>({value}),error=>({error}));
async function reached(promise){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Race barrier not reached')),15000);})]);}finally{clearTimeout(timer);}}

// Hold only explicit test barriers; every lock/query/update remains real SQL.
function instrument(database,controls){
 const original=database.$transaction.bind(database);
 database.$transaction=(run,options)=>original(async tx=>{
  const proxy=new Proxy(tx,{get(target,key){
   if(key==='$queryRaw')return async(...args)=>{
    if(controls.lockAttempt&&args.some(value=>typeof value==='string'&&value.includes(':vip-playback:'))){
     const attempt=controls.lockAttempt;controls.lockAttempt=null;
     const [{pid}]=await tx.$queryRaw`SELECT pg_backend_pid()::int AS pid`;attempt.resolve(pid);
    }
    return tx.$queryRaw(...args);
   };
   if(key==='playbackSession')return new Proxy(tx.playbackSession,{get(model,method){
    if(method==='update'||method==='updateMany')return async options=>{
     const gate=controls.update;
     if(gate&&gate.method===method&&options.where.id===gate.id){controls.update=null;gate.entered.resolve();await gate.release.promise;}
     return model[method](options);
    };
    const value=Reflect.get(model,method);return typeof value==='function'?value.bind(model):value;
   }});
   const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
  }});
  const value=await run(proxy);
  if(controls.commit){const gate=controls.commit;controls.commit=null;gate.entered.resolve();await gate.release.promise;}
  return value;
 },options);
 return ()=>{database.$transaction=original;};
}

test('VIP reservation extensions and admissions serialize across expiry on independent PostgreSQL connections',{skip:process.env.RUN_DB_TESTS!=='1',timeout:180000},async t=>{
 const db=await isolatedDatabase(t,'hh_reservation_race'),other=createDatabase(process.env.DATA_BASE_URL,{schema:db.appSchema}),observer=createDatabase(process.env.DATA_BASE_URL,{schema:db.appSchema});
 t.after(async()=>{await other.$disconnect();await observer.$disconnect();});
 const base=new Date(),deadline=new Date(+base+3600000);let clock=base;
 await seedPlans(db,'ETB');
 const user=await db.user.create({data:{username:'ReservationRace',usernameCanonical:'reservationrace',passwordHash:await hashPassword(randomUUID())}});
 const login=randomBytes(32).toString('hex'),viewerToken=randomBytes(32).toString('hex'),csrf=randomBytes(32).toString('hex');
 const viewer=await db.viewerSession.create({data:{tokenHash:hash(viewerToken),expiresAt:deadline}}),account=await db.userSession.create({data:{userId:user.id,tokenHash:hash(login),csrfToken:csrf,expiresAt:deadline}});
 await db.membership.create({data:{userId:user.id,planId:'monthly',planName:'Isolated fixture',durationMonths:1,amountMinor:0,currency:'ETB',activatedAt:base,expiresAt:deadline,approvedByAdminId:'isolated-fixture',source:'MANUAL'}});
 const video=await db.video.create({data:{id:'reservation-race',title:'Fixture',filename:'fixture.mp4',mimeType:'video/mp4',sizeBytes:1000,uploadedAt:base,accessType:'VIP'}});
 const app=createApplication({db,config:{timezone:'Africa/Nairobi',currency:'ETB'},now:()=>clock});t.after(()=>app.close());
 const capacity=createPlaybackCapacity({db:other,config:{},production:false,now:()=>clock});
 const controls={},otherControls={},restore=instrument(db,controls),restoreOther=instrument(other,otherControls);t.after(()=>{restore();restoreOther();});
 await observer.$queryRaw`SELECT 1`;
 const req={headers:{cookie:`hh_viewer=${viewerToken}; hh_session=${login}`,'x-csrf-token':csrf}},res={getHeader(){},setHeader(){}};
 const data=()=>({videoId:video.id,viewerId:viewer.id,userId:user.id,accountSessionId:account.id,accessType:'VIP',requestKey:randomUUID(),lastHeartbeatAt:clock,lastPosition:0,expiresAt:deadline});
 const reserve=()=>other.$transaction(tx=>capacity.reserve(tx,data()),{timeout:15000});
 const beat=id=>app.heartbeat(req,res,id,{sequence:1,position:0,playing:false,seeking:false,state:'PLAYING',playedSeconds:0});
 const active=()=>observer.playbackSession.count({where:{...capacity.active(clock),userId:user.id,accessType:'VIP'}});
 async function pair(){
  clock=base;await db.playbackSession.deleteMany({where:{userId:user.id}});
  const first=await reserve(),second=await reserve();
  await db.playbackSession.update({where:{id:first.id},data:{reservedUntil:new Date(+base+1000),authorizedUntil:deadline}});
  await db.playbackSession.update({where:{id:second.id},data:{authorizedUntil:deadline}});
  return {first,second};
 }
 async function blocked(pid,settled){
  // Inspect only this test transaction's PID, never unrelated database users.
  const end=Date.now()+2000;
  while(Date.now()<end){
   if(settled())return false;
   const [row]=await observer.$queryRaw`SELECT cardinality(pg_blocking_pids(${pid}::int))::int AS blocked`;
   if(row.blocked>0)return true;
  }
  return false;
 }

 for(const extension of ['heartbeat','disconnect'])await t.test(`${extension} holds admission until its reservation extension commits`,async()=>{
  const {first}=await pair(),gate={id:first.id,method:extension==='heartbeat'?'update':'updateMany',entered:deferred(),release:deferred()};controls.update=gate;
  const extending=result(extension==='heartbeat'?beat(first.id):app.playback.disconnect(req,res,first.id));let admitting;
  try{
   await reached(gate.entered.promise);clock=new Date(+base+2000);
   const attempt=deferred();otherControls.lockAttempt=attempt;let settled=false;
   admitting=result(reserve()).then(value=>{settled=true;return value;});
   const pid=await reached(attempt.promise);assert.equal(await blocked(pid,()=>settled),true,'admission bypassed the extending account lock');
  }finally{gate.release.resolve();}
  const extended=await extending;assert.equal(extended.error,undefined,extended.error?.message);
  assert.equal((await admitting).error?.code,'VIP_STREAM_LIMIT');assert.equal(await active(),2);
 });

 await t.test('admission that reuses an expired slot prevents a late heartbeat from reviving it',async()=>{
  const {first,second}=await pair();clock=new Date(+base+2000);
  const gate={entered:deferred(),release:deferred()};otherControls.commit=gate;
  const admitting=result(reserve());let heartbeat;
  try{
   await reached(gate.entered.promise);
   const attempt=deferred();controls.lockAttempt=attempt;let settled=false;
   heartbeat=result(beat(first.id)).then(value=>{settled=true;return value;});
   const pid=await reached(attempt.promise);assert.equal(await blocked(pid,()=>settled),true,'heartbeat bypassed admission account lock');
  }finally{gate.release.resolve();}
  assert.equal((await admitting).error,undefined);
  assert.equal((await heartbeat).error?.status,404);assert.equal(await active(),2);
  assert.equal(+(await db.playbackSession.findUnique({where:{id:first.id}})).reservedUntil,+base+1000);
  assert.equal((await beat(second.id)).accepted,true,'ordinary current heartbeats must keep working');
  assert.equal(await active(),2);
 });
});
