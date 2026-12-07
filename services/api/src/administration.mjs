import {HttpError,body,send,pager,videoDTO,addMonths,isUUID,supportContact} from './domain.mjs';
import {Prisma} from './database.mjs';
import {canonicalEmail,normalizeSupportContacts,settingsDefaults,supportContacts} from './settings.mjs';
import {createAnalytics} from './analytics.mjs';
import {activePlayback} from './playback-capacity.mjs';
export const publicVideoWhere={available:true,published:true,adminUnavailable:false};
const clean=value=>JSON.parse(JSON.stringify(value));
const reason=data=>{if(typeof (data.reason??data.note)!=='string'||(data.reason??data.note).trim().length<3||(data.reason??data.note).length>4000)throw new HttpError(400,'Enter a reason of 3–4,000 characters.');return(data.reason??data.note).trim();};
const version=data=>{if(!Number.isInteger(data.version)||data.version<0)throw new HttpError(400,'Refresh the record before changing it.');return data.version;};
const owner=admin=>{if(admin.role!=='OWNER')throw new HttpError(403,'Only an owner can manage administrator access and platform settings.');};
const uuid=(id)=>{if(!isUUID(id))throw new HttpError(400,'Invalid record ID.');return id;};
const selectedUser={id:true,username:true,displayName:true,status:true,version:true,createdAt:true,suspensionReason:true,statusChangedAt:true,statusChangedBy:true};
const videoAdmin=v=>({...videoDTO(v),id:v.id,publicId:v.publicId,sourceTitle:v.title,sourceDescription:v.description,titleOverride:v.titleOverride,descriptionOverride:v.descriptionOverride,published:v.published,sourceAvailable:v.available,sourceStatus:v.sourceStatus,sourceRetryAt:v.sourceRetryAt,sourceFailures:v.sourceFailures,adminUnavailable:v.adminUnavailable,version:v.version,visibility:!v.available||v.adminUnavailable?'UNAVAILABLE':v.published?'PUBLISHED':'HIDDEN',qualifiedViews:v._count?.views||0,telegram:{kind:v.telegramKind,sourceId:v.telegramSourceId,messageId:v.telegramMessageId}});
export function createAdministration({db,config,settings,audit,now}){
 const table=name=>Prisma.raw(`"${db.appSchema||'public'}"."${name}"`),analytics=createAnalytics({db,settings,now});
 const membershipStatus=m=>({...m,status:m.revokedAt?'REVOKED':m.expiresAt<=now()?'EXPIRED':'ACTIVE'});
 async function listVideos(url){const page=pager(url),q=(url.searchParams.get('q')||'').trim(),visibility=url.searchParams.get('visibility')||'all',availability=url.searchParams.get('availability')||'all',sort=url.searchParams.get('sort')||'latest';
  if(q.length>100||!['all','published','hidden'].includes(visibility)||!['all','available','unavailable'].includes(availability)||!['latest','oldest','most-viewed','longest'].includes(sort))throw new HttpError(400,'Invalid video filters.');
  const where={...(visibility==='all'?{}:{published:visibility==='published'}),...(availability==='available'?{available:true,adminUnavailable:false}:availability==='unavailable'?{OR:[{available:false},{adminUnavailable:true}]}:{}),...(q?{AND:[{OR:['title','titleOverride','filename','description','descriptionOverride'].map(key=>({[key]:{contains:q,mode:'insensitive'}}))}]}:{})};
  const orderBy=sort==='most-viewed'?[{views:{_count:'desc'}},{id:'asc'}]:sort==='longest'?[{durationSeconds:{sort:'desc',nulls:'last'}},{id:'asc'}]:[{uploadedAt:sort==='oldest'?'asc':'desc'},{id:'asc'}];
  const [rows,total]=await Promise.all([db.video.findMany({where,...page,orderBy,include:{_count:{select:{views:true}}}}),db.video.count({where})]);return{items:rows.map(videoAdmin),total};
 }
 async function membershipAction(id,data,admin){
  const note=reason(data),key=uuid(data.operationKey),action=id?data.action:'activate';if(!['activate','extend','change-plan'].includes(action))throw new HttpError(400,'Invalid membership operation.');
  const found=id?await db.membership.findUnique({where:{id:uuid(id)}}):null;if(id&&!found)throw new HttpError(404,'Membership not found.');const userId=found?.userId||uuid(data.userId);
  return db.$transaction(async tx=>{
   await tx.$queryRaw`SELECT id FROM ${table('hh_users')} WHERE id=${userId}::uuid FOR UPDATE`;
   const prior=await tx.adminAuditLog.findUnique({where:{operationKey:key}});if(prior){if(prior.userId!==userId||prior.adminId!==admin.id||prior.action!==({activate:'MEMBERSHIP_MANUALLY_ACTIVATED',extend:'MEMBERSHIP_EXTENDED','change-plan':'MEMBERSHIP_PACKAGE_CHANGED'}[action])||(id&&prior.targetId!==id))throw new HttpError(409,'This operation reference has already been used.');return{membership:prior.after,alreadyApplied:true};}
   const user=await tx.user.findUnique({where:{id:userId}});if(!user)throw new HttpError(404,'User not found.');if(user.status!=='ACTIVE')throw new HttpError(409,'Restore the account before changing membership.');const at=now();
   if(id)await tx.$queryRaw`SELECT id FROM ${table('hh_memberships')} WHERE id=${id}::uuid FOR UPDATE`;
   let current=id?await tx.membership.findUnique({where:{id}}):null,result;
   if(id){if(current.version!==version(data))throw new HttpError(409,'Membership changed. Refresh first.');if(current.revokedAt||current.expiresAt<=at)throw new HttpError(409,'This membership is not active. Create a new activation instead.');}
   if(action==='extend'){
    if(!Number.isInteger(data.months)||data.months<1||data.months>144)throw new HttpError(400,'Extend by 1–144 months.');result=await tx.membership.update({where:{id},data:{expiresAt:addMonths(current.expiresAt,data.months),version:{increment:1}}});
   }else{
    const plan=await tx.membershipPlan.findFirst({where:{id:data.planId,active:true}});if(!plan)throw new HttpError(400,'Select an enabled package.');
    const active=await tx.membership.findFirst({where:{userId,revokedAt:null,expiresAt:{gt:at}}});if(action==='activate'&&active)throw new HttpError(409,'This user already has an active membership. Extend it or change its package.');
    if(current)await tx.membership.update({where:{id},data:{revokedAt:at,revokeReason:`Package changed: ${note}`,version:{increment:1}}});
    result=await tx.membership.create({data:{userId,planId:plan.id,planName:plan.name,durationMonths:plan.durationMonths,amountMinor:plan.priceMinor,currency:plan.currency,activatedAt:at,expiresAt:addMonths(at,plan.durationMonths),approvedByAdminId:admin.id,source:'MANUAL',operationKey:key}});
   }
   await audit(tx,admin,{activate:'MEMBERSHIP_MANUALLY_ACTIVATED',extend:'MEMBERSHIP_EXTENDED','change-plan':'MEMBERSHIP_PACKAGE_CHANGED'}[action],'Membership',id||result.id,current,result,{userId,note,operationKey:key});return{membership:result};
  },{timeout:15000});
 }
 async function handle(req,res,url,admin){
  const path=url.pathname,method=req.method,get=method==='GET',page=pager(url),q=(url.searchParams.get('q')||'').trim();if(q.length>100)throw new HttpError(400,'Search is too long.');
  if(path==='/api/admin/me'&&get){send(res,200,admin);return true;}
  if(path==='/api/admin/playback-sessions'&&get){
   const at=now(),where=activePlayback(at);
   const [items,total]=await Promise.all([db.playbackSession.findMany({where,...page,orderBy:{lastHeartbeatAt:'desc'},select:{id:true,user:{select:{id:true,username:true}},video:{select:{publicId:true,title:true,titleOverride:true}},accessType:true,clientLabel:true,startedAt:true,lastHeartbeatAt:true,state:true,sequence:true,reservedUntil:true,expiresAt:true,lastError:true}}),db.playbackSession.count({where})]);
   // BUFFERING is the admission default until the first actual player report.
   send(res,200,{items:items.map(p=>({...p,reportedState:p.sequence===0&&p.state==='BUFFERING'?null:p.state,heartbeatStatus:p.sequence===0?'AWAITING_PLAYER':+at-+p.lastHeartbeatAt>45000?'DELAYED':'CURRENT'})),total});return true;
  }
  const playbackPath=/^\/api\/admin\/playback-sessions\/([\w-]+)\/terminate$/.exec(path);
  if(playbackPath&&method==='POST'){
   // OWNER and ADMIN already manage user suspension/content; use those same
   // approved roles. OWNER is the existing super-administrator equivalent.
   if(!['OWNER','ADMIN'].includes(admin.role))throw new HttpError(403,'Playback management is not permitted.');
   const id=uuid(playbackPath[1]),note=reason(await body(req));
   const result=await db.$transaction(async tx=>{
    await tx.$queryRaw`SELECT id FROM ${table('hh_playback_sessions')} WHERE id=${id}::uuid FOR UPDATE`;
    const before=await tx.playbackSession.findUnique({where:{id}});if(!before)throw new HttpError(404,'Playback session not found.');
    if(before.revokedAt)return {terminated:true,alreadyTerminated:true};
    const at=now();await tx.playbackSession.update({where:{id},data:{state:'TERMINATED',revokedAt:at,reservedUntil:at,authorizedUntil:at}});
    await audit(tx,admin,'PLAYBACK_TERMINATED','PlaybackSession',id,{state:before.state},{state:'TERMINATED',terminatedAt:at},{note,userId:before.userId});
    return {terminated:true};
   },{timeout:15000});send(res,200,result);return true;
  }
  if(path==='/api/admin/security-events'&&get){owner(admin);const [items,total]=await Promise.all([db.securityEvent.findMany({...page,orderBy:{lastSeenAt:'desc'}}),db.securityEvent.count()]);send(res,200,{items,total});return true;}
  if(path==='/api/admin/videos'&&get){send(res,200,await listVideos(url));return true;}
  const videoPath=/^\/api\/admin\/videos\/([\w-]+)$/.exec(path);
  if(videoPath){const record=await db.video.findFirst({where:{OR:[{id:videoPath[1]},...(isUUID(videoPath[1])?[{publicId:videoPath[1]}]:[])]},include:{_count:{select:{views:true}}}});if(!record)throw new HttpError(404,'Video not found.');if(get){send(res,200,videoAdmin(record));return true;}
   if(method==='POST'){const data=await body(req),note=reason(data);version(data);if((data.title!==null&&(typeof data.title!=='string'||!data.title.trim()||data.title.length>300))||(data.description!==null&&(typeof data.description!=='string'||data.description.length>10000))||typeof data.published!=='boolean'||typeof data.unavailable!=='boolean'||(data.accessType!==undefined&&!['VIP','FREE'].includes(data.accessType)))throw new HttpError(400,'Enter a title, description and valid visibility settings.');
    const result=await db.$transaction(async tx=>{const before=await tx.video.findUnique({where:{id:record.id}});const changed=await tx.video.updateMany({where:{id:record.id,version:data.version},data:{titleOverride:data.title===null?null:data.title.trim(),descriptionOverride:data.description,published:data.published,adminUnavailable:data.unavailable,...(data.accessType?{accessType:data.accessType}:{}),version:{increment:1}}});if(!changed.count)throw new HttpError(409,'This video changed. Refresh first.');const after=await tx.video.findUnique({where:{id:record.id}});const action=before.accessType!==after.accessType?'VIDEO_ACCESS_CHANGED':before.published!==after.published?(after.published?'VIDEO_PUBLISHED':'VIDEO_HIDDEN'):before.adminUnavailable!==after.adminUnavailable?'VIDEO_AVAILABILITY_CHANGED':'VIDEO_INFORMATION_CHANGED';await audit(tx,admin,action,'Video',record.id,videoAdmin(before),videoAdmin(after),{note});return after;});send(res,200,videoAdmin(result));return true;}
  }
  if(path==='/api/admin/users'&&get){const status=url.searchParams.get('status')||'all';if(!['all','ACTIVE','SUSPENDED'].includes(status))throw new HttpError(400,'Invalid account status.');const where={...(q?{usernameCanonical:url.searchParams.get('exact')==='true'?q.toLowerCase():{contains:q.toLowerCase()}}:{}),...(status==='all'?{}:{status})};const [rows,total]=await Promise.all([db.user.findMany({where,...page,orderBy:{createdAt:'desc'},select:{...selectedUser,memberships:{where:{revokedAt:null,expiresAt:{gt:now()}},orderBy:{expiresAt:'desc'},take:1},_count:{select:{likes:true,watchedVideos:true}}}}),db.user.count({where})]);send(res,200,{items:rows.map(u=>({...u,memberships:u.memberships.map(membershipStatus)})),total});return true;}
  const userPath=/^\/api\/admin\/users\/([\w-]+)$/.exec(path);
  if(userPath&&get){const id=uuid(userPath[1]),user=await db.user.findUnique({where:{id},select:{...selectedUser,memberships:{orderBy:{activatedAt:'desc'}},requests:{orderBy:{createdAt:'desc'},take:100},likes:{orderBy:{createdAt:'desc'},take:20,select:{createdAt:true,video:{select:{id:true,title:true,titleOverride:true}}}},watchedVideos:{orderBy:{lastWatchedAt:'desc'},take:20,select:{lastWatchedAt:true,video:{select:{id:true,title:true,titleOverride:true}}}},_count:{select:{likes:true,watchedVideos:true,requests:true}}}});if(!user)throw new HttpError(404,'User not found.');send(res,200,{...user,memberships:user.memberships.map(membershipStatus)});return true;}
  if(path==='/api/admin/memberships'&&get){const status=url.searchParams.get('status')||'active';if(!['active','expired','revoked','all'].includes(status))throw new HttpError(400,'Invalid membership status.');const where={...(status==='active'?{revokedAt:null,expiresAt:{gt:now()}}:status==='expired'?{revokedAt:null,expiresAt:{lte:now()}}:status==='revoked'?{revokedAt:{not:null}}:{}),...(q?{user:{usernameCanonical:{contains:q.toLowerCase()}}}:{})};const [items,total]=await Promise.all([db.membership.findMany({where,...page,include:{user:{select:{id:true,username:true}}},orderBy:{activatedAt:'desc'}}),db.membership.count({where})]);send(res,200,{items:items.map(membershipStatus),total});return true;}
  if(path==='/api/admin/memberships'&&method==='POST'){send(res,201,await membershipAction(null,await body(req),admin));return true;}
  const membershipPath=/^\/api\/admin\/memberships\/([\w-]+)(?:\/(change))?$/.exec(path);
  if(membershipPath){const id=uuid(membershipPath[1]);if(get&&!membershipPath[2]){const record=await db.membership.findUnique({where:{id},include:{user:{select:{id:true,username:true}},request:true}});if(!record)throw new HttpError(404,'Membership not found.');send(res,200,{...membershipStatus(record),auditLogs:await db.adminAuditLog.findMany({where:{targetType:'Membership',targetId:id},orderBy:{createdAt:'desc'},take:100})});return true;}if(method==='POST'&&membershipPath[2]){send(res,200,await membershipAction(id,await body(req),admin));return true;}}
  if(path==='/api/admin/comments'&&get){const status=url.searchParams.get('status')||'all',videoId=url.searchParams.get('videoId');if(!['all','PUBLISHED','HIDDEN','DELETED'].includes(status))throw new HttpError(400,'Invalid comment status.');const where={...(status==='all'?{}:{status}),...(videoId?{videoId}:{}),...(q?{OR:[{body:{contains:q,mode:'insensitive'}},{user:{usernameCanonical:{contains:q.toLowerCase()}}}]}:{})};const [items,total]=await Promise.all([db.comment.findMany({where,...page,include:{user:{select:{id:true,username:true}},video:{select:{id:true,title:true,titleOverride:true}}},orderBy:{createdAt:'desc'}}),db.comment.count({where})]);send(res,200,{items,total});return true;}
  const commentPath=/^\/api\/admin\/comments\/([\w-]+)$/.exec(path);
  if(commentPath&&method==='POST'){const id=uuid(commentPath[1]),data=await body(req),note=reason(data);version(data);if(!['hide','restore','delete'].includes(data.action))throw new HttpError(400,'Invalid moderation action.');if(data.action==='delete'&&data.confirmDelete!==true)throw new HttpError(400,'Confirm comment deletion.');const result=await db.$transaction(async tx=>{await tx.$queryRaw`SELECT id FROM ${table('hh_comments')} WHERE id=${id}::uuid FOR UPDATE`;const before=await tx.comment.findUnique({where:{id}});if(!before)throw new HttpError(404,'Comment not found.');if(before.version!==data.version)throw new HttpError(409,'Comment changed. Refresh first.');if(before.status==='DELETED')throw new HttpError(409,'Deleted comments cannot be restored or changed.');const after=await tx.comment.update({where:{id},data:{status:{hide:'HIDDEN',restore:'PUBLISHED',delete:'DELETED'}[data.action],moderationReason:note,moderatedBy:admin.id,moderatedAt:now(),...(data.action==='delete'?{deletedAt:now()}:{}),version:{increment:1}}});await audit(tx,admin,{hide:'COMMENT_HIDDEN',restore:'COMMENT_RESTORED',delete:'COMMENT_DELETED'}[data.action],'Comment',id,before,after,{note,userId:before.userId});return after;});send(res,200,result);return true;}
  if(path==='/api/admin/analytics'&&get){
   const result=await db.$transaction(async tx=>{
    const [lock]=await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(hashtext(${`${db.appSchema||'public'}:hub-analytics`})) AS locked`;
    if(!lock.locked)throw new HttpError(503,'Analytics is busy. Please try again shortly.');
    await tx.$executeRaw`SET LOCAL statement_timeout='4s'`;
    return createAnalytics({db:Object.defineProperty(Object.create(tx),'appSchema',{value:db.appSchema}),settings,now})(url);
   },{timeout:15000});send(res,200,result);return true;
  }
  if(path==='/api/admin/settings'&&get){owner(admin);const {adminBootstrapAt,...stored}=await settings.get();send(res,200,{...stored,supportContacts:supportContacts(stored)});return true;}
  if(path==='/api/admin/settings/support-contacts'&&method==='POST'){
   owner(admin);
   const data=await body(req),note=reason(data),expected=version(data),contacts=normalizeSupportContacts(data.contacts);
   const saved=await db.$transaction(async tx=>{
    const before=await tx.platformSettings.upsert({where:{id:'platform'},create:settingsDefaults(config),update:{}});
    const changed=await tx.platformSettings.updateMany({where:{id:'platform',version:expected},data:{supportContacts:contacts,version:{increment:1}}});
    if(!changed.count)throw new HttpError(409,'Settings changed. Close this form and reopen it to get the latest contacts.');
    await audit(tx,admin,'TELEGRAM_SUPPORT_CHANGED','PlatformSettings','platform',{supportContacts:supportContacts(before)},{supportContacts:contacts},{note});
    return {version:expected+1,supportContacts:contacts};
   },{timeout:15000});
   settings.invalidate();send(res,200,saved);return true;
  }
  if(path==='/api/admin/settings'&&method==='POST'){
   owner(admin);const data=await body(req),note=reason(data);version(data);if(typeof data.platformName!=='string'||!data.platformName.trim()||data.platformName.length>80||typeof data.defaultCurrency!=='string'||!/^[A-Z]{3}$/.test(data.defaultCurrency)||!['PUBLIC','SIGNED_IN','MEMBERS'].includes(data.streamingAccess)||typeof data.registrationOpen!=='boolean'||typeof data.maintenanceMode!=='boolean'||typeof data.maintenanceMessage!=='string'||data.maintenanceMessage.length<1||data.maintenanceMessage.length>500||typeof data.timezone!=='string')throw new HttpError(400,'Check the platform settings.');try{new Intl.DateTimeFormat('en',{timeZone:data.timezone}).format(now());}catch{throw new HttpError(400,'Enter a valid IANA timezone.');}
   const values={platformName:data.platformName.trim(),defaultCurrency:data.defaultCurrency,timezone:data.timezone,registrationOpen:data.registrationOpen,maintenanceMode:data.maintenanceMode,maintenanceMessage:data.maintenanceMessage.trim(),streamingAccess:data.streamingAccess};
   // Retain the legacy setting for older clients and initial setup.
   if(data.supportUsername!==undefined){
    if(typeof data.supportUsername!=='string')throw new HttpError(400,'Enter a Telegram username.');
    try{values.supportUsername=supportContact(data.supportUsername);}catch{throw new HttpError(400,'Use a direct human Telegram username or t.me account URL.');}
   }
   if(data.supportDisplayName!==undefined){
    if(typeof data.supportDisplayName!=='string'||data.supportDisplayName.length>80)throw new HttpError(400,'Check the support display name.');
    values.supportDisplayName=data.supportDisplayName.trim()||null;
   }
   // Keep settings and all conditional audits atomic; hosted DB round trips can
   // exceed Prisma's default five seconds, so this transaction allows fifteen.
   const result=await db.$transaction(async tx=>{await tx.platformSettings.upsert({where:{id:'platform'},create:settingsDefaults(config),update:{}});const before=await tx.platformSettings.findUnique({where:{id:'platform'}}),changed=await tx.platformSettings.updateMany({where:{id:'platform',version:data.version},data:{...values,version:{increment:1}}});if(!changed.count)throw new HttpError(409,'Settings changed. Refresh first.');const after=await tx.platformSettings.findUnique({where:{id:'platform'}});const safe=r=>{const{adminBootstrapAt,...rest}=r;return rest;};await audit(tx,admin,'PLATFORM_SETTINGS_CHANGED','PlatformSettings','platform',safe(before),safe(after),{note});if(before.maintenanceMode!==after.maintenanceMode)await audit(tx,admin,after.maintenanceMode?'MAINTENANCE_ENABLED':'MAINTENANCE_DISABLED','PlatformSettings','platform',{maintenanceMode:before.maintenanceMode},{maintenanceMode:after.maintenanceMode},{note});if(before.supportUsername!==after.supportUsername)await audit(tx,admin,'TELEGRAM_SUPPORT_CHANGED','PlatformSettings','platform',{supportUsername:before.supportUsername},{supportUsername:after.supportUsername},{note});return safe(after);},{timeout:15000});settings.invalidate();send(res,200,result);return true;
  }
  if(path==='/api/admin/plans'&&get){send(res,200,{items:await db.membershipPlan.findMany({orderBy:{sortOrder:'asc'}})});return true;}
  const planPath=/^\/api\/admin\/plans\/([\w-]+)$/.exec(path);
  if(planPath&&method==='POST'){owner(admin);const data=await body(req),note=reason(data);if(typeof data.name!=='string'||!data.name.trim()||data.name.length>80||!Number.isInteger(data.priceMinor)||data.priceMinor<1||data.priceMinor>1000000000||!Number.isInteger(data.durationMonths)||data.durationMonths<1||data.durationMonths>144||!Number.isInteger(data.sortOrder)||Math.abs(data.sortOrder)>10000||typeof data.active!=='boolean'||!/^[A-Z]{3}$/.test(data.currency||''))throw new HttpError(400,'Check the package name, price, currency, duration and order.');const result=await db.$transaction(async tx=>{await tx.$queryRaw`SELECT id FROM ${table('hh_membership_plans')} WHERE id=${planPath[1]} FOR UPDATE`;const before=await tx.membershipPlan.findUnique({where:{id:planPath[1]}});if(!before)throw new HttpError(404,'Package not found.');if(new Date(data.updatedAt).getTime()!==before.updatedAt.getTime())throw new HttpError(409,'Package changed. Refresh first.');const after=await tx.membershipPlan.update({where:{id:before.id},data:{name:data.name.trim(),priceMinor:data.priceMinor,currency:data.currency,durationMonths:data.durationMonths,sortOrder:data.sortOrder,active:data.active}});await audit(tx,admin,'MEMBERSHIP_PLAN_CHANGED','MembershipPlan',before.id,before,after,{note});return after;});send(res,200,result);return true;}
  if(path==='/api/admin/administrators'&&get){owner(admin);const where=q?{OR:[{email:{contains:q,mode:'insensitive'}},{name:{contains:q,mode:'insensitive'}}]}:{};send(res,200,{items:await db.administrator.findMany({where,...page,orderBy:{createdAt:'asc'}}),total:await db.administrator.count({where})});return true;}
  const adminPath=/^\/api\/admin\/administrators\/([\w-]+)$/.exec(path);
  if((path==='/api/admin/administrators'||adminPath)&&method==='POST'){
   owner(admin);const data=await body(req),note=reason(data),id=adminPath?uuid(adminPath[1]):null,email=id?null:canonicalEmail(data.email);if(typeof data.name!=='string'||!data.name.trim()||data.name.length>80||!['OWNER','ADMIN'].includes(data.role)||!['ACTIVE','DISABLED'].includes(data.status))throw new HttpError(400,'Check the administrator name, role and status.');
   try{const result=await db.$transaction(async tx=>{await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`${db.appSchema||'public'}:administrators`}))::text`;const before=id?await tx.administrator.findUnique({where:{id}}):null;if(id&&!before)throw new HttpError(404,'Administrator not found.');if(id&&before.version!==version(data))throw new HttpError(409,'Administrator changed. Refresh first.');if(before?.role==='OWNER'&&before.status==='ACTIVE'&&(data.role!=='OWNER'||data.status!=='ACTIVE')&&(await tx.administrator.count({where:{role:'OWNER',status:'ACTIVE'}}))<=1)throw new HttpError(409,'Keep at least one active owner.');const after=id?await tx.administrator.update({where:{id},data:{name:data.name.trim(),role:data.role,status:data.status,version:{increment:1}}}):await tx.administrator.create({data:{email,name:data.name.trim(),role:data.role,status:data.status,createdBy:admin.id}});await audit(tx,admin,id?'ADMINISTRATOR_ACCESS_CHANGED':'ADMINISTRATOR_APPROVED','Administrator',after.id,before,after,{note});return after;});send(res,id?200:201,result);}catch(error){if(error.code==='P2002')throw new HttpError(409,'This administrator email is already approved.');throw error;}return true;
  }
  if(path==='/api/admin/audit-logs'&&get){const where={};for(const key of ['adminId','action','targetType','targetId']){const value=url.searchParams.get(key);if(value){if(value.length>100)throw new HttpError(400,'Invalid audit filter.');where[key]=value;}}const from=url.searchParams.get('from'),to=url.searchParams.get('to');if(from||to){if([from,to].some(v=>v&&!/^\d{4}-\d{2}-\d{2}$/.test(v)))throw new HttpError(400,'Use YYYY-MM-DD dates.');const timezone=(await settings.get()).timezone;const bounds=await analytics.range(new URL(`${url.origin}/?preset=custom&from=${from||'1970-01-01'}&to=${to||now().toISOString().slice(0,10)}`),timezone);where.createdAt={gte:bounds.from,lt:bounds.to};}const [items,total]=await Promise.all([db.adminAuditLog.findMany({where,...page,orderBy:[{createdAt:'desc'},{id:'desc'}]}),db.adminAuditLog.count({where})]);send(res,200,{items,total});return true;}
  return false;
 }
 return {handle,listVideos,membershipAction};
}
