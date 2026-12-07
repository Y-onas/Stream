import {randomBytes,createHash,scrypt as scryptCallback,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {thumbnailKey} from './thumbnail-key.mjs';
const rawScrypt=promisify(scryptCallback);let cryptoWork=0;
async function scrypt(...args){if(cryptoWork)throw new HttpError(503,'Account security is busy. Please try again shortly.');cryptoWork++;try{return await rawScrypt(...args);}finally{cryptoWork--;}}
export class HttpError extends Error {constructor(status,message,code){super(message);this.status=status;this.code=code;}}
export const hash=value=>createHash('sha256').update(value).digest('hex');
// Test credentials travel over HTTP and must not authenticate on production.
export const sessionTokenHash=(value,config)=>hash(config.sslipFullTest?`${config.publicOrigin}\0${value}`:value);
export const token=()=>randomBytes(32).toString('hex');
export const isUUID=value=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
export const userDTO=user=>({id:user.id,username:user.username,displayName:user.displayName||null,status:user.status,createdAt:user.createdAt});
export const videoDTO=v=>({id:v.publicId,accessType:v.accessType,title:v.titleOverride??v.title,titleUnverified:v.titleOverride?false:v.titleUnverified,description:v.descriptionOverride??v.description,filename:v.filename,mimeType:v.mimeType,sizeBytes:Number(v.sizeBytes),uploadedAt:v.uploadedAt,durationSeconds:v.durationSeconds,artwork:v.artwork,thumbnailUrl:`/api/videos/${v.publicId}/thumbnail?v=${thumbnailKey(v)}`,...(v._count?{viewCount:v._count.views}:{})});
export function username(value){if(typeof value!=='string'||!/^[A-Za-z][A-Za-z0-9_]{2,29}$/.test(value.trim()))throw new HttpError(400,'Use 3–30 letters, numbers or underscores, starting with a letter.','INVALID_USERNAME');return {username:value.trim(),usernameCanonical:value.trim().toLowerCase()};}
export function password(value){if(typeof value!=='string'||value.length<12||value.length>128||Buffer.byteLength(value)>512)throw new HttpError(400,'Use a password between 12 and 128 characters.','INVALID_PASSWORD');return value;}
export async function hashPassword(value){const salt=randomBytes(16).toString('hex');const key=await scrypt(value,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024});return `scrypt$32768$8$1$${salt}$${key.toString('hex')}`;}
export async function verifyPassword(value,stored){const [type,n,r,p,salt,key]=String(stored).split('$');if(type!=='scrypt'||n!=='32768'||r!=='8'||p!=='1'||!/^[a-f0-9]{32}$/.test(salt)||!/^[a-f0-9]{128}$/.test(key))return false;const actual=await scrypt(value,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024});return timingSafeEqual(actual,Buffer.from(key,'hex'));}
export function addMonths(date,months){const d=new Date(date),day=d.getUTCDate();d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+months);const end=new Date(d);end.setUTCMonth(end.getUTCMonth()+1,0);d.setUTCDate(Math.min(day,end.getUTCDate()));return d;}
export function supportContact(value){if(!value)return null;let name=value.trim().replace(/^@/,'');if(name.startsWith('https://')){const url=new URL(name);if(url.hostname!=='t.me'||url.search||url.hash)throw Error('Use a direct human Telegram account username or t.me URL');name=url.pathname.replace(/^\/|\/$/g,'');}if(!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(name)||/bot$/i.test(name))throw Error('Invalid human Telegram support username');return name;}
export function publicSupportContact({username,displayName=null,hours=null},message){
  return {username:`@${username}`,displayName,hours,url:`https://t.me/${username}${message?`?text=${encodeURIComponent(message)}`:''}`};
}
export function handoff(request,contacts){
  const amount=(request.amountMinorSnapshot/100).toLocaleString('en-US',{maximumFractionDigits:2});
  const message=`Hello, I want to buy the ${request.planNameSnapshot} package (${amount} ${request.currencySnapshot}). My Habeshan HUB username is @${request.usernameSnapshot}. My subscription reference is ${request.reference}.`;
  const options=contacts.map(contact=>publicSupportContact(contact,message)),first=options[0];
  return {contacts:options,supportUsername:first?.username||null,url:first?.url||null,message,manualSendRequired:true};
}
export function publicRequest(r,contact){return {id:r.id,videoId:r.intendedVideoPublicId||null,reference:r.reference,username:r.usernameSnapshot,planId:r.planId,planName:r.planNameSnapshot,durationMonths:r.durationMonthsSnapshot,amountMinor:r.amountMinorSnapshot,currency:r.currencySnapshot,status:r.status,createdAt:r.createdAt,handoff:handoff(r,contact)};}
export async function body(req){if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))throw new HttpError(415,'Use application/json.');let size=0,parts=[];for await(const chunk of req){size+=chunk.length;if(size>16384)throw new HttpError(413,'Request is too large.');parts.push(chunk);}try{const data=JSON.parse(Buffer.concat(parts).toString());if(!data||Array.isArray(data)||typeof data!=='object')throw Error();return data;}catch{throw new HttpError(400,'Invalid JSON request.');}}
export function cookies(req){const result={};for(const item of String(req.headers.cookie||'').split(';')){const i=item.indexOf('=');if(i>0)result[item.slice(0,i).trim()]=item.slice(i+1).trim();}return result;}
export function cookie(res,name,value,{production=false,age=30*86400}={}){const previous=res.getHeader('Set-Cookie')||[];res.setHeader('Set-Cookie',[...(Array.isArray(previous)?previous:[previous]),`${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${production?'; Secure':''}`]);}
export function send(res,status,data){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data,(_,v)=>typeof v==='bigint'?String(v):v));}
export function pager(url){const limit=Math.min(100,Math.max(1,Number(url.searchParams.get('limit')||24)));const offset=Number(url.searchParams.get('offset')||0);if(!Number.isInteger(limit)||!Number.isInteger(offset)||offset<0||offset>100000)throw new HttpError(400,'Invalid page.');return{take:limit,skip:offset};}
export function cursorPage(url){const page=pager(url);if(url.searchParams.has('cursor')){try{const cursor=JSON.parse(Buffer.from(url.searchParams.get('cursor'),'base64url'));if(cursor.sort!==(url.searchParams.get('sort')||'latest')||cursor.q!==(url.searchParams.get('q')||'')||!Number.isInteger(cursor.offset)||cursor.offset<0||cursor.offset>100000)throw Error();page.skip=cursor.offset;}catch{throw new HttpError(400,'Invalid catalogue cursor.');}}return page;}
