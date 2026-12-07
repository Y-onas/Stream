import {randomBytes,timingSafeEqual} from 'node:crypto';
import {Prisma} from './database.mjs';
import {HttpError,hash,sessionTokenHash,token,userDTO,videoDTO,username,password,hashPassword,verifyPassword,addMonths,publicRequest,body,cookies,cookie,send,pager,cursorPage,isUUID} from './domain.mjs';
import {createAdminAuth} from './admin-auth.mjs';
import {activeSupportContacts,createSettings,publicSettings} from './settings.mjs';
import {createAdministration,publicVideoWhere} from './administration.mjs';
import {createPlayback} from './playback.mjs';
import {lifecycleUpdate} from './playback-capacity.mjs';
import {createSecurityEvents} from './security-events.mjs';
import {createOperations} from './operations.mjs';

const SESSION='hh_session',VIEWER='hh_viewer';
const safeEqual=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const validPosition=n=>Number.isFinite(n)&&n>=0&&n<=7*86400;
const validHeartbeat=data=>data&&validPosition(data.position)&&Number.isInteger(data.sequence)&&data.sequence>=1&&typeof data.playing==='boolean'&&typeof data.seeking==='boolean'
  &&(data.state===undefined||['PLAYING','PAUSED','BUFFERING','DISCONNECTED'].includes(data.state))
  &&(data.playedSeconds===undefined||(Number.isFinite(data.playedSeconds)&&data.playedSeconds>=0&&data.playedSeconds<=45));
const withViewCount={_count:{select:{views:true}}};
const jsonValue=v=>JSON.parse(JSON.stringify(v));
const publicMembership=m=>m?{id:m.id,planName:m.planName,activatedAt:m.activatedAt,expiresAt:m.expiresAt,revokedAt:m.revokedAt,status:m.revokedAt?'REVOKED':m.expiresAt<=new Date()?'EXPIRED':'ACTIVE'}:null;
export function createApplication({db,config,production=false,now=()=>new Date(),adminAuth=createAdminAuth(config,{db})}){
  const limits=new Map(),salt=token(),settings=createSettings(db,config);
  const cookieOptions={production:production&&!config.sslipFullTest};
  const administration=createAdministration({db,config,settings,audit,now});
  new Intl.DateTimeFormat('en',{timeZone:config.timezone}).format(now());
  const snapshot=()=>now();
  const playbackAuth=createPlayback({db,config,production,actor,viewer,settings,now,limit});
  const security=createSecurityEvents(db,now);
  const operations=createOperations({db,config,now});
  let cleaning=false;
  const cleanupTimer=setInterval(()=>{if(cleaning)return;cleaning=true;void playbackAuth.capacity.cleanup().catch(()=>{}).finally(()=>{cleaning=false;});},60000);cleanupTimer.unref();
  let syncState=null,nextRatePruneAt=0;
  const table=name=>Prisma.raw(`"${db.appSchema||'public'}"."${name}"`);
  function limit(req,name,count,window,subject){
    const key=hash(`${salt}|${subject||req.headers['x-client-ip']||req.socket.remoteAddress}|${name}`),time=+snapshot();
    let item=limits.get(key);if(!item||item.end<=time){
      if(!item&&limits.size>=5000){
        // Prune at most once a second and reject before insertion. An attacker
        // supplying fresh client addresses cannot grow this map indefinitely.
        if(time>=nextRatePruneAt){nextRatePruneAt=time+1000;for(const [oldKey,old]of limits)if(old.end<=time)limits.delete(oldKey);}
        if(limits.size>=5000)throw new HttpError(429,'Please try again later.');
      }
      item={count:0,end:time+window};limits.set(key,item);
    }if(++item.count>count)throw new HttpError(429,'Too many attempts. Please try again later.');
  }
  async function actor(req,res,{required=false,csrf=false,onInvalidSession}={}){
    const raw=cookies(req)[SESSION];let session;
    if(raw&&/^[a-f0-9]{64}$/.test(raw))session=await db.userSession.findUnique({where:{tokenHash:sessionTokenHash(raw,config)},include:{user:true}});
    if(!session||session.expiresAt<=snapshot()||session.user.status!=='ACTIVE'){
      // Only a recognized login cookie AND its matching CSRF token may trigger
      // cleanup of an expired/suspended login's playback. Missing or forged
      // credentials must never revoke another browser's reservation.
      if(session&&csrf&&safeEqual(req.headers['x-csrf-token'],session.csrfToken))await onInvalidSession?.(session);
      if(raw)cookie(res,SESSION,'',{...cookieOptions,age:0});if(required)throw new HttpError(401,'Please sign in to continue.');return null;
    }
    if(csrf&&!safeEqual(req.headers['x-csrf-token'],session.csrfToken))throw new HttpError(403,'Please refresh your session and try again.');
    return session;
  }
  async function newSession(user,database){const value=token(),csrfToken=token();await database.userSession.create({data:{userId:user.id,tokenHash:sessionTokenHash(value,config),csrfToken,expiresAt:new Date(+snapshot()+30*86400000)}});return {value,data:{user:userDTO(user),csrfToken}};}
  async function viewer(req,res,{create=false,optional=false}={}){
    const raw=cookies(req)[VIEWER];let session;
    if(raw&&/^[a-f0-9]{64}$/.test(raw))session=await db.viewerSession.findUnique({where:{tokenHash:sessionTokenHash(raw,config)}});
    if(session&&session.expiresAt>snapshot())return session;
    if(optional)return null;
    if(!create)throw new HttpError(401,'Playback session expired. Start playback again.');
    const value=token();session=await db.viewerSession.create({data:{tokenHash:sessionTokenHash(value,config),expiresAt:new Date(+snapshot()+30*86400000)}});cookie(res,VIEWER,value,cookieOptions);return session;
  }
  async function membership(userId){return db.membership.findFirst({where:{userId,revokedAt:null,expiresAt:{gt:snapshot()}},orderBy:{expiresAt:'desc'}});}
  async function audit(tx,admin,action,targetType,targetId,before,after,extra={}){await tx.adminAuditLog.create({data:{adminId:admin.id,action,targetType,targetId,...extra,...(before?{before:jsonValue(before)}:{}),...(after?{after:jsonValue(after)}:{})}});}
  async function catalogue(url,owned={}){
    const sort=url.searchParams.get('sort')||'latest',q=(url.searchParams.get('q')||'').trim();if(!['latest','oldest','most-viewed','longest'].includes(sort)||q.length>100)throw new HttpError(400,'Invalid catalogue query.');
    const {take,skip}=cursorPage(url),ids=url.searchParams.get('ids')?.split(',');if(ids&&(ids.length>100||ids.some(id=>!isUUID(id))))throw new HttpError(400,'Invalid video IDs.');
    const accessType=url.searchParams.get('access');if(accessType&&!['VIP','FREE'].includes(accessType))throw new HttpError(400,'Invalid access classification.');
    const where={...publicVideoWhere,...owned,...(accessType?{accessType}:{}),...(q?{OR:[{titleOverride:{contains:q,mode:'insensitive'}},{title:{contains:q,mode:'insensitive'}},{filename:{contains:q,mode:'insensitive'}}]}:{}),...(ids?{publicId:{in:ids}}:{})};
    const orderBy=sort==='most-viewed'?[{views:{_count:'desc'}},{uploadedAt:'desc'},{id:'asc'}]:sort==='longest'?[{durationSeconds:{sort:'desc',nulls:'last'}},{uploadedAt:'desc'},{id:'asc'}]:[{uploadedAt:sort==='oldest'?'asc':'desc'},{id:'asc'}];
    const [rows,total]=await Promise.all([db.video.findMany({where,orderBy,take,skip,include:withViewCount}),db.video.count({where})]);
    const nextCursor=skip+rows.length<total?Buffer.from(JSON.stringify({offset:skip+rows.length,sort,q:url.searchParams.get('q')||''})).toString('base64url'):null;
    return {items:rows.map(videoDTO),total,nextCursor,source:'postgresql',sync:syncState?.source||null,capabilities:{viewRanking:true,durationSorting:true,comments:true}};
  }
  async function trending(period){
    if(!['day','week','month'].includes(period))throw new HttpError(400,'Invalid period.');
    const {timezone}=await settings.get();
    const rows=await db.$queryRaw`SELECT v."videoId",count(*) AS views FROM ${table('hh_video_views')} v JOIN ${table('hh_videos')} m ON m.id=v."videoId" WHERE m.published AND m.available AND NOT m."adminUnavailable" AND m."accessType"='VIP' AND v."accessType"='VIP' AND v."qualifiedAt">=(date_trunc(${period}, ${snapshot()}::timestamptz AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone}) GROUP BY "videoId" ORDER BY views DESC,"videoId" ASC LIMIT 24`;
    const records=await db.video.findMany({where:{id:{in:rows.map(r=>r.videoId)},...publicVideoWhere,accessType:'VIP'},include:withViewCount}),map=new Map(records.map(v=>[v.id,v]));return {available:true,period,items:rows.flatMap(r=>map.has(r.videoId)?[videoDTO(map.get(r.videoId))]:[])};
  }
  async function newRequest(user,planId,videoId){
    // Optional return navigation must not block membership requests when a
    // video is hidden, removed or the link contains an unusable public ID.
    if(videoId!==undefined&&videoId!==null&&(!isUUID(videoId)||!await db.video.findFirst({where:{publicId:videoId,...publicVideoWhere},select:{id:true}})))videoId=undefined;
    if(typeof planId!=='string')throw new HttpError(400,'Select a membership package.');
    const existing=await db.subscriptionRequest.findFirst({where:{userId:user.id,planId,status:'PENDING'}});if(existing){if(videoId&&existing.intendedVideoPublicId!==videoId)return db.subscriptionRequest.update({where:{id:existing.id},data:{intendedVideoPublicId:videoId,version:{increment:1}}});return existing;}
    const plan=await db.membershipPlan.findFirst({where:{id:planId,active:true}});if(!plan)throw new HttpError(400,'This package is not available.');
    for(let attempt=0;attempt<3;attempt++)try{return await db.subscriptionRequest.create({data:{reference:`HH-${randomBytes(8).toString('hex').toUpperCase()}`,userId:user.id,usernameSnapshot:user.username,intendedVideoPublicId:videoId||null,planId:plan.id,planNameSnapshot:plan.name,durationMonthsSnapshot:plan.durationMonths,amountMinorSnapshot:plan.priceMinor,currencySnapshot:plan.currency}});}catch(error){if(error.code!=='P2002')throw error;const pending=await db.subscriptionRequest.findFirst({where:{userId:user.id,planId,status:'PENDING'}});if(pending)return pending;}
    throw new HttpError(409,'Request could not be created. Please retry.');
  }
  async function processRequest(id,data,admin){
    if(!isUUID(id)||!['approve','reject','verify','note'].includes(data.action)||!Number.isInteger(data.version))throw new HttpError(400,'Invalid request operation.');
    const note=typeof data.note==='string'?data.note.trim():'';if(note.length>4000)throw new HttpError(400,'Note is too long.');
    const target=await db.subscriptionRequest.findUnique({where:{id},select:{userId:true}});if(!target)throw new HttpError(404,'Subscription request not found.');
    return db.$transaction(async tx=>{
      await tx.$queryRaw`SELECT id FROM ${table('hh_users')} WHERE id=${target.userId}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM ${table('hh_subscription_requests')} WHERE id=${id}::uuid FOR UPDATE`;
      const request=await tx.subscriptionRequest.findUnique({where:{id},include:{membership:true}});if(!request)throw new HttpError(404,'Subscription request not found.');
      if(data.action==='approve'&&request.status==='APPROVED')return {request,membership:request.membership,alreadyApproved:true};
      if(request.version!==data.version)throw new HttpError(409,'This request changed. Refresh before processing it.');
      if(request.status!=='PENDING'&&data.action!=='note')throw new HttpError(409,'This request has already been processed.');
      if(['approve','verify'].includes(data.action)&&data.manualPaymentConfirmed!==true)throw new HttpError(400,'Confirm your manual review of the Telegram payment proof.');
      if(['reject','note'].includes(data.action)&&!note)throw new HttpError(400,'Enter an internal note.');
      const user=await tx.user.findUnique({where:{id:request.userId}});if(data.action==='approve'&&await tx.membership.findFirst({where:{userId:request.userId,revokedAt:null,expiresAt:{gt:snapshot()}}}))throw new HttpError(409,'This user already has an active membership. Use membership management to extend it or change its package.');if(data.action==='approve'&&user.status!=='ACTIVE')throw new HttpError(409,'Restore the suspended account before approving membership.');
      const at=snapshot(),change={version:{increment:1},...(note?{internalNote:note}:{}),...(data.action==='approve'?{status:'APPROVED',verificationStatus:'VERIFIED',processedByAdminId:admin.id,processedAt:at}:data.action==='reject'?{status:'REJECTED',verificationStatus:'REJECTED',processedByAdminId:admin.id,processedAt:at}:data.action==='verify'?{verificationStatus:'VERIFIED'}:{})};
      const updated=await tx.subscriptionRequest.update({where:{id},data:change});let activated;
      if(data.action==='approve'){
        activated=await tx.membership.create({data:{requestId:id,userId:request.userId,planId:request.planId,planName:request.planNameSnapshot,durationMonths:request.durationMonthsSnapshot,amountMinor:request.amountMinorSnapshot,currency:request.currencySnapshot,activatedAt:at,expiresAt:addMonths(at,request.durationMonthsSnapshot),approvedByAdminId:admin.id}});
        await audit(tx,admin,'MEMBERSHIP_ACTIVATED','Membership',activated.id,null,activated,{userId:request.userId,requestId:id,note});
      }
      await audit(tx,admin,{approve:'SUBSCRIPTION_APPROVED',reject:'SUBSCRIPTION_REJECTED',verify:'PAYMENT_MANUALLY_VERIFIED',note:'SUBSCRIPTION_NOTE_ADDED'}[data.action],'SubscriptionRequest',id,{status:request.status,verificationStatus:request.verificationStatus,internalNote:request.internalNote},{status:updated.status,verificationStatus:updated.verificationStatus,internalNote:updated.internalNote},{userId:request.userId,requestId:id,note});
      return {request:updated,membership:activated||null};
    },{timeout:15000});
  }
  async function heartbeat(req,res,id,data,final=false){
    const reports=final?data:[data];
    if(!isUUID(id)||!reports.every(validHeartbeat))throw new HttpError(400,'Invalid playback update.');
    const owner=await viewer(req,res),accountSession=await actor(req,res,{csrf:true,onInvalidSession:async stale=>{
      const play=await db.playbackSession.findUnique({where:{id}});if(play?.viewerId===owner.id&&play.accountSessionId===stale.id)await playbackAuth.invalidate(play);
    }}),platform=await settings.get();let deniedPlay;
    try{return await db.$transaction(async tx=>{
      // Admission and every VIP reservation extension take the account lock
      // before the playback-row lock. Otherwise a heartbeat could revive an
      // expired slot after admission has already reused it. Only inspect a
      // session owned by this viewer/login before choosing the lock scope.
      let reservationAt;
      if(accountSession){
        const vip=await tx.playbackSession.findFirst({where:{id,viewerId:owner.id,accountSessionId:accountSession.id,accessType:'VIP'},select:{userId:true}});
        if(vip)reservationAt=await playbackAuth.capacity.lockVIP(tx,vip.userId);
      }
      const play=await playbackAuth.load(tx,id,true),at=reservationAt??snapshot();
      if(!play||play.viewerId!==owner.id||play.expiresAt<=at||play.revokedAt||["EXPIRED","TERMINATED"].includes(play.state)||!play.reservedUntil||play.reservedUntil<=at||!play.authorizedUntil||play.authorizedUntil<=at)throw new HttpError(404,'Playback session not found or expired.');
      if(play.accountSessionId&&accountSession?.id!==play.accountSessionId)throw new HttpError(403,'Playback session does not belong to this account.');
      try{
        if(play.accessType!==play.video.accessType)throw new HttpError(403,'Playback access changed. Start playback again.','PLAYBACK_ACCESS_CHANGED');
        await playbackAuth.policy(play.video,play.accountSessionId,tx,platform,play);
      }catch(error){if([403,404].includes(error.status))deniedPlay=play;throw error;}
      const pending=reports.filter(report=>report.sequence>play.sequence);
      if(!pending.length)return {accepted:false,qualified:!!play.qualifiedAt};
      if(pending.some((report,index)=>report.sequence!==play.sequence+index+1))throw new HttpError(409,'Restart the playback statistics session.');
      let position=play.lastPosition,progress=0;
      const elapsed=(at-play.lastHeartbeatAt)/1000;
      // Final reports can arrive together. Assess them against one server
      // time budget so the second sample isn't lost to a zero-length interval.
      for(const report of pending){
        if(play.video.durationSeconds&&report.position>play.video.durationSeconds+2)throw new HttpError(400,'Invalid playback position.');
        const advance=report.position-position;position=report.position;
        if(report.playing&&!report.seeking&&advance>0&&advance<=elapsed*2.5+1)progress+=Math.min(advance,report.playedSeconds??advance);
      }
      const credit=elapsed>0&&elapsed<=45?Math.min(30,elapsed,progress):0,last=pending.at(-1);
      const watched=play.watchedSeconds+credit,threshold=play.video.durationSeconds&&play.video.durationSeconds<60?play.video.durationSeconds/2:30;
      let qualified=play.qualifiedAt,inserted=false;
      if(!qualified&&watched>=threshold){
        if(play.userId)await tx.watchedVideo.upsert({where:{userId_videoId:{userId:play.userId,videoId:play.videoId}},create:{userId:play.userId,videoId:play.videoId,firstWatchedAt:at,lastWatchedAt:at},update:{lastWatchedAt:at}});
        const bucket=Math.floor(+at/86400000),result=await tx.videoView.createMany({data:[{playbackSessionId:play.id,videoId:play.videoId,viewerId:owner.id,userId:play.userId,accessType:play.accessType,dedupeKey:hash(`${play.videoId}|${owner.id}|${bucket}`),userDedupeKey:play.userId?hash(`${play.videoId}|${play.userId}|${bucket}`):null,watchedSeconds:watched,qualifiedAt:at}],skipDuplicates:true});
        qualified=at;inserted=result.count===1;
      }
      const lifecycle=lifecycleUpdate(play,last.state||(last.playing?'PLAYING':'PAUSED'),at);
      if(lifecycle.reservedUntil<=at)throw new HttpError(410,'Paused session expired. Start playback again.','PLAYBACK_SESSION_EXPIRED');
      await tx.playbackSession.update({where:{id},data:{...lifecycle,sequence:last.sequence,lastHeartbeatAt:at,lastPosition:last.position,progressUpdatedAt:at,watchedSeconds:watched,qualifiedAt:qualified}});
      return {accepted:true,qualified:!!qualified,counted:inserted,recoveryUntil:lifecycle.reservedUntil};
    },{timeout:10000});}catch(error){
      // Persist a trusted access denial only after rollback releases the row
      // lock. Throwing inside the transaction must not undo the revocation.
      if(deniedPlay)await playbackAuth.invalidate(deniedPlay);throw error;
    }
  }
  async function overview(){
    const {timezone}=await settings.get();
    const [users,videos,qualifiedViews,activeMemberships,pendingRequests,periods]=await Promise.all([db.user.count(),db.video.count({where:{available:true}}),db.videoView.count(),db.membership.count({where:{revokedAt:null,expiresAt:{gt:snapshot()}}}),db.subscriptionRequest.count({where:{status:'PENDING'}}),db.$queryRaw`SELECT count(*) FILTER (WHERE "qualifiedAt">=(date_trunc('day',${snapshot()}::timestamptz AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone})) AS today,count(*) FILTER (WHERE "qualifiedAt">=(date_trunc('week',${snapshot()}::timestamptz AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone})) AS week,count(*) FILTER (WHERE "qualifiedAt">=(date_trunc('month',${snapshot()}::timestamptz AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone})) AS month FROM ${table('hh_video_views')}`]);
    return {registeredUsers:users,videos,qualifiedViews,viewsToday:Number(periods[0].today),viewsThisWeek:Number(periods[0].week),viewsThisMonth:Number(periods[0].month),activeMemberships,pendingRequests,timezone};
  }
  async function authorizeMedia(req,res,id){
    // Catalogue cover JPEGs are intentionally public, including VIP covers.
    // This only authorizes an image; video bytes use playback.stream and grants.
    const platform=await settings.get();if(platform.maintenanceMode)throw new HttpError(503,platform.maintenanceMessage,'MAINTENANCE');
    if(!isUUID(id))throw new HttpError(404,'Video not found.');
    const video=await db.video.findFirst({where:{publicId:id,...publicVideoWhere}});if(!video)throw new HttpError(404,'Video not found.');
    return video;
  }
  async function handle(req,res,url){
    const path=url.pathname,method=req.method,isGet=method==='GET',adminRoute=path==='/api/admin'||path.startsWith('/api/admin/');
    if(path==='/api/admin/config'&&isGet){send(res,200,{publishableKey:config.clerkPublishableKey,configured:!!config.clerkPublishableKey&&!!config.clerkSecretKey,provider:'google'});return true;}
    const platform=adminRoute?null:await settings.get();
    if(platform){if(path==='/api/config'&&isGet){send(res,200,publicSettings(platform));return true;}if(platform.maintenanceMode&&!['/api/auth/me','/api/auth/login','/api/auth/logout','/api/auth/logout-everywhere','/api/auth/password'].includes(path))throw new HttpError(503,platform.maintenanceMessage,'MAINTENANCE');}
    if(path==='/api/videos'&&isGet){send(res,200,await catalogue(url));return true;}
    if(path==='/api/trending'&&isGet){send(res,200,await trending(url.searchParams.get('period')||'day'));return true;}
    if(path==='/api/playback/authorize'&&method==='POST'){limit(req,'playback-start',40,60000);const data=await body(req);send(res,201,await playbackAuth.authorize(req,res,data.videoId,data.position??0,data));return true;}
    const grantAction=/^\/api\/playback\/([\w-]+)\/(renew|terminate|disconnect)$/.exec(path);
    if(grantAction&&method==='POST'){
      limit(req,'playback-renew',60,60000);
      const [,id,action]=grantAction,data=await body(req);
      if(action==='terminate'){
        let qualified=false,result;
        try{
          // Process only the bounded final queue before invalidating its session.
          if(Array.isArray(data.heartbeats)&&data.heartbeats.length>0&&data.heartbeats.length<=2){
            try{qualified=(await heartbeat(req,res,id,data.heartbeats,true)).qualified;}
            catch(error){if(!(error instanceof HttpError))throw error;}
          }
        }finally{result=await playbackAuth.terminate(req,res,id);}
        send(res,200,qualified?{...result,qualified}:result);
      }else send(res,200,await playbackAuth[action](req,res,id));
      return true;
    }
    const meta=/^\/api\/videos\/([\w-]+)$/.exec(path);if(meta&&isGet){if(!isUUID(meta[1]))throw new HttpError(404,'Video not found.');const video=await db.video.findFirst({where:{publicId:meta[1],...publicVideoWhere},include:withViewCount});if(!video)throw new HttpError(404,'Video not found.');send(res,200,videoDTO(video));return true;}
    const commentVideo=/^\/api\/videos\/([\w-]+)\/comments$/.exec(path);
    if(commentVideo){
      if(!isUUID(commentVideo[1]))throw new HttpError(404,'Video not found.');const video=await db.video.findFirst({where:{publicId:commentVideo[1],...publicVideoWhere},select:{id:true}});if(!video)throw new HttpError(404,'Video not found.');
      if(isGet){const {take,skip}=pager(url),where={videoId:video.id,status:'PUBLISHED'};const [rows,total]=await Promise.all([db.comment.findMany({where,take,skip,orderBy:[{createdAt:'desc'},{id:'asc'}],include:{user:{select:{id:true,username:true,displayName:true}}}}),db.comment.count({where})]);send(res,200,{available:true,items:rows.map(c=>({id:c.id,body:c.body,createdAt:c.createdAt,author:{id:c.user.id,displayName:c.user.displayName||c.user.username}})),total,nextOffset:skip+rows.length<total?skip+rows.length:null});return true;}
      if(method==='POST'){limit(req,'comments',12,60000);const session=await actor(req,res,{required:true,csrf:true}),data=await body(req);if(typeof data.body!=='string'||!data.body.trim()||data.body.trim().length>2000)throw new HttpError(400,'Write a comment of 1–2,000 characters.');const c=await db.comment.create({data:{videoId:video.id,userId:session.userId,body:data.body.trim()}});send(res,201,{id:c.id,body:c.body,createdAt:c.createdAt,author:{id:session.userId,displayName:session.user.displayName||session.user.username}});return true;}
    }
    if(path==='/api/plans'&&isGet){send(res,200,{items:await db.membershipPlan.findMany({where:{active:true},orderBy:{sortOrder:'asc'}})});return true;}
    if(path==='/api/auth/username'&&isGet){limit(req,'availability',40,60000);const input=username(url.searchParams.get('username'));send(res,200,{username:input.username,available:!(await db.user.findUnique({where:{usernameCanonical:input.usernameCanonical},select:{id:true}}))});return true;}
    if(path==='/api/auth/me'&&isGet){const session=await actor(req,res);send(res,200,session?{user:userDTO(session.user),csrfToken:session.csrfToken,membership:publicMembership(await membership(session.userId))}:{user:null,csrfToken:null,membership:null});return true;}
    if(path==='/api/me/profile'&&method==='POST'){
      const session=await actor(req,res,{required:true,csrf:true}),data=await body(req);
      if(typeof data.displayName!=='string'||data.displayName.trim().length>50||/[\u0000-\u001f\u007f]/.test(data.displayName))throw new HttpError(400,'Use a display name of up to 50 characters.');
      const user=await db.user.update({where:{id:session.userId},data:{displayName:data.displayName.trim()||null}});send(res,200,{user:userDTO(user)});return true;
    }
    if(path==='/api/me/library'&&isGet){
      const session=await actor(req,res,{required:true}),userId=session.userId;
      const where={userId,video:publicVideoWhere};
      const [likes,saved,watched,current]=await Promise.all([db.videoLike.findMany({where,select:{video:{select:{publicId:true}}}}),db.savedVideo.findMany({where,select:{video:{select:{publicId:true}}}}),db.watchedVideo.count({where}),membership(userId)]);
      send(res,200,{userId,likedIds:likes.map(v=>v.video.publicId),savedIds:saved.map(v=>v.video.publicId),counts:{liked:likes.length,saved:saved.length,watched},membership:publicMembership(current)});return true;
    }
    if(path==='/api/me/videos'&&isGet){
      const session=await actor(req,res,{required:true}),kind=url.searchParams.get('kind');
      if(!['liked','saved','watched'].includes(kind))throw new HttpError(400,'Select a profile collection.');
      const relation={liked:'likes',saved:'savedBy',watched:'watchedBy'}[kind];send(res,200,await catalogue(url,{[relation]:{some:{userId:session.userId}}}));return true;
    }
    const progressPath=/^\/api\/me\/videos\/([\w-]+)\/progress$/.exec(path);
    if(progressPath&&isGet){
      // Only playback authorization creates this cookie. A parallel progress
      // lookup must never replace the viewer that owns a newly issued grant.
      const session=await actor(req,res,{required:true}),owner=await viewer(req,res,{optional:true});
      if(!isUUID(progressPath[1]))throw new HttpError(404,'Video not found.');
      const video=await db.video.findFirst({where:{publicId:progressPath[1],...publicVideoWhere},select:{id:true,durationSeconds:true}});if(!video)throw new HttpError(404,'Video not found.');
      // An actively playing different device is not a resume checkpoint for
      // this device. Each session keeps its own independent progress row.
      const progress=await db.playbackSession.findFirst({where:{userId:session.userId,videoId:video.id,lastPosition:{gt:0},progressUpdatedAt:{not:null},OR:[...(owner?[{viewerId:owner.id}]:[]),{state:{in:['PAUSED','DISCONNECTED','EXPIRED','TERMINATED']}},{reservedUntil:{lte:snapshot()}}]},orderBy:[{progressUpdatedAt:'desc'},{id:'desc'}],select:{lastPosition:true,progressUpdatedAt:true}});
      send(res,200,{progress:progress?{position:progress.lastPosition,updatedAt:progress.progressUpdatedAt,completed:video.durationSeconds?progress.lastPosition/video.durationSeconds>.95:false}:null});return true;
    }
    const libraryItem=/^\/api\/me\/videos\/([\w-]+)\/(liked|saved)$/.exec(path);
    if(libraryItem&&method==='POST'){
      limit(req,'library',120,60000);const session=await actor(req,res,{required:true,csrf:true}),data=await body(req);
      if(typeof data.selected!=='boolean')throw new HttpError(400,'Choose whether to keep this video.');
      if(!isUUID(libraryItem[1]))throw new HttpError(404,'Video not found.');const video=await db.video.findFirst({where:{publicId:libraryItem[1],...publicVideoWhere},select:{id:true,publicId:true}});if(!video)throw new HttpError(404,'Video not found.');
      const model=libraryItem[2]==='liked'?db.videoLike:db.savedVideo,where={userId:session.userId,videoId:video.id};
      if(data.selected)await model.upsert({where:{userId_videoId:where},create:where,update:{}});else await model.deleteMany({where});
      send(res,200,{videoId:video.publicId,selected:data.selected});return true;
    }
    if(['/api/auth/register','/api/auth/login'].includes(path)&&method==='POST'){
      limit(req,path,path.endsWith('register')?8:20,15*60000);const data=await body(req),input=username(data.username),pass=password(data.password);let user;
      if(path.endsWith('register')){if(!(await settings.get()).registrationOpen)throw new HttpError(403,'New account registration is currently closed.');try{user=await db.user.create({data:{...input,passwordHash:await hashPassword(pass)}});}catch(error){if(error.code==='P2002')throw new HttpError(409,'This username is unavailable.','USERNAME_UNAVAILABLE');throw error;}}
      else{user=await db.user.findUnique({where:{usernameCanonical:input.usernameCanonical}});const valid=await verifyPassword(pass,user?.passwordHash||await hashPassword('Unregistered-account-timing-placeholder'));if(!user||!valid)throw new HttpError(401,'Username or password is incorrect.');if(user.status!=='ACTIVE')throw new HttpError(403,'This account is suspended. Contact support.');}
      const previous=cookies(req)[SESSION];
      const issued=await db.$transaction(async tx=>{
        // Password changes take this same lock. An old-password login may not
        // create a session after the password-change transaction revoked them.
        await tx.$queryRaw`SELECT id FROM ${table('hh_users')} WHERE id=${user.id}::uuid FOR UPDATE`;
        const current=await tx.user.findUnique({where:{id:user.id}});
        if(!current||current.passwordHash!==user.passwordHash)throw new HttpError(401,'Username or password is incorrect.');
        if(current.status!=='ACTIVE')throw new HttpError(403,'This account is suspended. Contact support.');
        if(previous)await tx.userSession.deleteMany({where:{tokenHash:sessionTokenHash(previous,config)}});
        return newSession(current,tx);
      },{timeout:15000});
      cookie(res,SESSION,issued.value,cookieOptions);send(res,path.endsWith('register')?201:200,issued.data);return true;
    }
    if(['/api/auth/logout','/api/auth/logout-everywhere','/api/auth/password'].includes(path)&&method==='POST'){
      limit(req,'account-security',8,60000);const session=await actor(req,res,{required:true,csrf:true});let newHash;
      if(path==='/api/auth/password'){const data=await body(req);password(data.newPassword);if(typeof data.currentPassword!=='string'||data.currentPassword.length>128||!await verifyPassword(data.currentPassword,session.user.passwordHash))throw new HttpError(400,'Current password is incorrect.');newHash=await hashPassword(data.newPassword);}
      await db.$transaction(async tx=>{
        await tx.$queryRaw`SELECT id FROM ${table('hh_users')} WHERE id=${session.userId}::uuid FOR UPDATE`;
        if(newHash){const current=await tx.user.findUnique({where:{id:session.userId}});if(current.passwordHash!==session.user.passwordHash)throw new HttpError(409,'Your account changed. Sign in again.');await tx.user.update({where:{id:session.userId},data:{passwordHash:newHash,version:{increment:1}}});}
        const all=path!=='/api/auth/logout';
        await tx.playbackSession.updateMany({where:{...(all?{userId:session.userId}:{accountSessionId:session.id}),revokedAt:null},data:{state:'TERMINATED',revokedAt:snapshot(),authorizedUntil:snapshot(),reservedUntil:snapshot()}});
        await tx.userSession.deleteMany({where:all?{userId:session.userId}:{id:session.id}});
      },{timeout:15000});
      cookie(res,SESSION,'',{...cookieOptions,age:0});send(res,200,{signedOut:true});return true;
    }
    if(path==='/api/me/membership'&&isGet){const session=await actor(req,res,{required:true}),contacts=activeSupportContacts(platform);const history=await db.membership.findMany({where:{userId:session.userId},orderBy:{activatedAt:'desc'}});send(res,200,{current:publicMembership(await membership(session.userId)),history:history.map(publicMembership),requests:(await db.subscriptionRequest.findMany({where:{userId:session.userId},orderBy:{createdAt:'desc'},take:50})).map(r=>publicRequest(r,contacts))});return true;}
    if(path==='/api/subscription-requests'&&method==='POST'){limit(req,'requests',15,60000);const session=await actor(req,res,{required:true,csrf:true}),data=await body(req);send(res,201,publicRequest(await newRequest(session.user,data.planId,data.videoId),activeSupportContacts(platform)));return true;}
    const ownRequest=/^\/api\/subscription-requests\/(HH-[A-F0-9]{16})$/.exec(path);
    if(ownRequest&&isGet){const session=await actor(req,res,{required:true}),record=await db.subscriptionRequest.findFirst({where:{reference:ownRequest[1],userId:session.userId}});if(!record)throw new HttpError(404,'Subscription request not found.');send(res,200,publicRequest(record,activeSupportContacts(platform)));return true;}
    const playback=/^\/api\/videos\/([\w-]+)\/playback$/.exec(path);
    if(playback&&method==='POST'){limit(req,'playback-start',40,60000);const data=await body(req);send(res,201,await playbackAuth.authorize(req,res,playback[1],data.position??0));return true;}
    const beat=/^\/api\/playback\/([\w-]+)\/heartbeat$/.exec(path);
    if(beat&&method==='POST'){limit(req,'heartbeat',240,60000);send(res,200,await heartbeat(req,res,beat[1],await body(req)));return true;}
    if(adminRoute){
      const admin=await adminAuth(req);if(!['OWNER','ADMIN'].includes(admin.role))throw new HttpError(403,'Administrator access is not permitted.','ADMIN_ACCESS_DENIED');if(method!=='GET')limit(req,'admin-mutation',120,60000);
      if(path==='/api/admin/operations'&&isGet){if(admin.role!=='OWNER')throw new HttpError(403,'Only an owner can view operational metrics.');send(res,200,await operations.get());return true;}
      if(await administration.handle(req,res,url,admin))return true;const page=pager(url),q=(url.searchParams.get('q')||'').trim();if(q.length>100)throw new HttpError(400,'Search is too long.');
      if(path==='/api/admin/overview'&&isGet){send(res,200,await overview());return true;}
      if(path==='/api/admin/users'&&isGet){const where=q?{usernameCanonical:{contains:q.toLowerCase()}}:{};send(res,200,{items:(await db.user.findMany({where,...page,orderBy:{createdAt:'desc'},select:{id:true,username:true,status:true,version:true,createdAt:true,memberships:{orderBy:{expiresAt:'desc'},take:1}}})).map(u=>({...u,memberships:u.memberships.map(publicMembership)})),total:await db.user.count({where})});return true;}
      const userPath=/^\/api\/admin\/users\/([\w-]+)(?:\/(status))?$/.exec(path);
      if(userPath){if(!isUUID(userPath[1]))throw new HttpError(400,'Invalid user ID.');if(isGet&&!userPath[2]){const user=await db.user.findUnique({where:{id:userPath[1]},select:{id:true,username:true,status:true,version:true,createdAt:true,memberships:{orderBy:{activatedAt:'desc'}},requests:{orderBy:{createdAt:'desc'}}}});if(!user)throw new HttpError(404,'User not found.');send(res,200,{...user,memberships:user.memberships.map(publicMembership)});return true;}
        if(method==='POST'&&userPath[2]==='status'){const data=await body(req);if(!['ACTIVE','SUSPENDED'].includes(data.status)||!Number.isInteger(data.version)||typeof data.note!=='string'||data.note.trim().length<3||data.note.length>4000)throw new HttpError(400,'Select a status and enter a reason.');const result=await db.$transaction(async tx=>{await tx.$queryRaw`SELECT id FROM ${table('hh_users')} WHERE id=${userPath[1]}::uuid FOR UPDATE`;const user=await tx.user.findUnique({where:{id:userPath[1]}});if(!user)throw new HttpError(404,'User not found.');if(user.version!==data.version)throw new HttpError(409,'This account changed. Refresh first.');const changed=await tx.user.update({where:{id:user.id},data:{status:data.status,suspensionReason:data.status==='SUSPENDED'?data.note.trim():null,statusChangedAt:snapshot(),statusChangedBy:admin.id,version:{increment:1}}});if(data.status==='SUSPENDED'){await tx.playbackSession.updateMany({where:{userId:user.id,revokedAt:null},data:{state:'TERMINATED',revokedAt:snapshot(),authorizedUntil:snapshot(),reservedUntil:snapshot()}});await tx.userSession.deleteMany({where:{userId:user.id}});}await audit(tx,admin,data.status==='SUSPENDED'?'ACCOUNT_SUSPENDED':'ACCOUNT_RESTORED','User',user.id,{status:user.status},{status:changed.status},{userId:user.id,note:data.note.trim()});return {...userDTO(changed),version:changed.version};});send(res,200,result);return true;}}
      if(path==='/api/admin/subscription-requests'&&isGet){const status=url.searchParams.get('status')||'PENDING';if(!['PENDING','APPROVED','REJECTED','ALL'].includes(status))throw new HttpError(400,'Invalid request status.');const where={...(status==='ALL'?{}:{status}),...(q?{OR:[{reference:{contains:q,mode:'insensitive'}},{usernameSnapshot:{contains:q,mode:'insensitive'}}]}:{})};send(res,200,{items:await db.subscriptionRequest.findMany({where,...page,orderBy:{createdAt:'desc'}}),total:await db.subscriptionRequest.count({where})});return true;}
      const requestPath=/^\/api\/admin\/subscription-requests\/([\w-]+)$/.exec(path);
      if(requestPath){if(!isUUID(requestPath[1]))throw new HttpError(400,'Invalid request ID.');if(isGet){const record=await db.subscriptionRequest.findUnique({where:{id:requestPath[1]},include:{user:{select:{id:true,username:true,status:true}},membership:true,auditLogs:{orderBy:{createdAt:'desc'}}}});if(!record)throw new HttpError(404,'Request not found.');send(res,200,record);return true;}if(method==='POST'){send(res,200,await processRequest(requestPath[1],await body(req),admin));return true;}}
      if(path==='/api/admin/memberships'&&isGet){const status=url.searchParams.get('status')||'active';if(!['active','expired','all'].includes(status))throw new HttpError(400,'Invalid membership status.');const where={...(status==='active'?{revokedAt:null,expiresAt:{gt:snapshot()}}:status==='expired'?{OR:[{expiresAt:{lte:snapshot()}},{revokedAt:{not:null}}]}:{}),...(q?{user:{usernameCanonical:{contains:q.toLowerCase()}}}:{})};send(res,200,{items:await db.membership.findMany({where,...page,include:{user:{select:{id:true,username:true}}},orderBy:{activatedAt:'desc'}}),total:await db.membership.count({where})});return true;}
      const revoke=/^\/api\/admin\/memberships\/([\w-]+)\/revoke$/.exec(path);
      if(revoke&&method==='POST'){const data=await body(req);if(!isUUID(revoke[1])||typeof data.note!=='string'||data.note.trim().length<3||data.note.length>4000)throw new HttpError(400,'Enter a revocation reason.');const target=await db.membership.findUnique({where:{id:revoke[1]},select:{userId:true}});if(!target)throw new HttpError(404,'Membership not found.');const result=await db.$transaction(async tx=>{await tx.$queryRaw`SELECT id FROM ${table('hh_users')} WHERE id=${target.userId}::uuid FOR UPDATE`;await tx.$queryRaw`SELECT id FROM ${table('hh_memberships')} WHERE id=${revoke[1]}::uuid FOR UPDATE`;const m=await tx.membership.findUnique({where:{id:revoke[1]}});if(!m)throw new HttpError(404,'Membership not found.');if(data.version!==undefined&&m.version!==data.version)throw new HttpError(409,'Membership changed. Refresh first.');if(m.revokedAt)return m;const changed=await tx.membership.update({where:{id:m.id},data:{revokedAt:snapshot(),revokeReason:data.note.trim(),version:{increment:1}}});await audit(tx,admin,'MEMBERSHIP_REVOKED','Membership',m.id,m,changed,{userId:m.userId,requestId:m.requestId,note:data.note.trim()});return changed;});send(res,200,result);return true;}
      if(path==='/api/admin/videos'&&isGet){const result=await catalogue(url);send(res,200,{...result,items:result.items.map(v=>({...v,qualifiedViews:v.viewCount}))});return true;}
      if(path==='/api/admin/audit-logs'&&isGet){send(res,200,{items:await db.adminAuditLog.findMany({...page,orderBy:{createdAt:'desc'}}),total:await db.adminAuditLog.count()});return true;}
      throw new HttpError(404,'Administrator endpoint not found.');
    }
    if(/^\/api\/(auth|me|subscription-requests|playback)(\/|$)/.test(path))throw new HttpError(404,'Endpoint not found.');
    return false;
  }
  return {db,config,handle,actor,authorizeMedia,playback:playbackAuth,security,operations,settings,catalogue,processRequest,heartbeat,newRequest,overview,attachSync(state){syncState=state;},async health(){await Promise.all([db.platformSettings.count(),db.administrator.count(),db.video.findFirst({select:{published:true,adminUnavailable:true,publicId:true,accessType:true}})]);return true;},async close(){clearInterval(cleanupTimer);security.close();operations.close();await db.$disconnect();}};
}
