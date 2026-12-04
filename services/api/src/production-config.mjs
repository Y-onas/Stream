import {createPlaybackGrants} from './playback-grants.mjs';
import pg from 'pg';

export class ConfigurationError extends Error{}
export function validateProductionEnvironment(env,config){
 const required=name=>{if(typeof env[name]!=='string'||!env[name].trim())throw new ConfigurationError(`${name} is required in production.`);return env[name];};
 const database=required('DATA_BASE_URL');let dbURL;
 try{dbURL=new URL(database);if(!['postgres:','postgresql:'].includes(dbURL.protocol)||!dbURL.hostname||!dbURL.username||!dbURL.password||dbURL.pathname==='/')throw Error();}catch{throw new ConfigurationError('DATA_BASE_URL must be a PostgreSQL connection URL with credentials and a database name.');}
 // Resolve query host overrides and conflicting TLS options exactly as the
 // installed driver does. Constructing a Client parses config; it never connects.
 let connection;try{connection=new pg.Client({connectionString:database}).connectionParameters;}catch{throw new ConfigurationError('DATA_BASE_URL has invalid database connection or TLS options.');}
 if(!['localhost','127.0.0.1','::1','postgres','database'].includes(connection.host)&&!(connection.ssl===true||(connection.ssl&&typeof connection.ssl==='object')))throw new ConfigurationError('DATA_BASE_URL must explicitly use provider-supported TLS for an external PostgreSQL server.');
 function origin(name,value){let url;try{url=new URL(value);if(url.protocol!=='https:'||url.username||url.password||url.origin!==value)throw Error();}catch{throw new ConfigurationError(`${name} must be an exact HTTPS origin without a path or credentials.`);}return url;}
 const publicOrigin=required('PUBLIC_ORIGIN'),publicURL=origin('PUBLIC_ORIGIN',publicOrigin);origin('ADMIN_ORIGIN',config.adminOrigin);
 const sslipHost=publicURL.hostname.endsWith('.sslip.io');
 const sslipFullTest=env.HUB_SSLIP_FULL_TEST==='1';
 const sslipPreview=!sslipFullTest&&(env.HUB_SSLIP_PREVIEW==='1'||(env.HUB_SSLIP_PREVIEW==='auto'&&sslipHost));
 if((sslipPreview||sslipFullTest)&&(!sslipHost||publicURL.port||config.adminOrigin!==publicOrigin))throw new ConfigurationError(`${sslipFullTest?'HUB_SSLIP_FULL_TEST':'HUB_SSLIP_PREVIEW'} requires the same generated sslip.io hostname for PUBLIC_ORIGIN and ADMIN_ORIGIN.`);
 const upstream=required('STREAM_ORIGIN');try{const url=new URL(upstream);if(!['http:','https:'].includes(url.protocol)||!url.hostname||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw Error();}catch{throw new ConfigurationError('STREAM_ORIGIN must be a private HTTP(S) service origin without credentials or a path.');}
 const stream=required('STREAM_SERVICE_TOKEN'),gateway=required('API_GATEWAY_TOKEN');if(stream.length<32||gateway.length<32||stream===gateway)throw new ConfigurationError('STREAM_SERVICE_TOKEN and API_GATEWAY_TOKEN must be independent secrets of at least 32 characters.');
 const developmentPair=/^pk_test_[A-Za-z0-9+/=_-]+$/.test(config.clerkPublishableKey||'')&&/^sk_test_[A-Za-z0-9+/=_-]+$/.test(config.clerkSecretKey||'');
 if(sslipFullTest){
  if((config.clerkPublishableKey||config.clerkSecretKey)&&!developmentPair)throw new ConfigurationError('HUB_SSLIP_FULL_TEST requires CLERK_PUBLIC_KEY and CLERK_SECRET_KEY from a Clerk development instance, or both blank.');
 }else if(!sslipPreview){
  if(!/^pk_live_[A-Za-z0-9+/=_-]+$/.test(config.clerkPublishableKey||''))throw new ConfigurationError('CLERK_PUBLIC_KEY (or existing CLERK_PUBLISHABLE_KEY alias) must be a production pk_live_ key for production startup.');
  if(!/^sk_live_[A-Za-z0-9+/=_-]+$/.test(config.clerkSecretKey||''))throw new ConfigurationError('CLERK_SECRET_KEY must be a production sk_live_ key for production startup and server-side identity/session checks.');
 }
 const port=Number(env.API_PORT||3000),pool=Number(env.DATABASE_POOL_MAX||8);if(!Number.isInteger(port)||port<1||port>65535)throw new ConfigurationError('API_PORT must be an integer from 1 to 65535.');
 if(!Number.isInteger(pool)||pool<1||pool>32)throw new ConfigurationError('DATABASE_POOL_MAX must be an integer from 1 to 32.');
 if(![1,2].includes(config.sessionUpstreamLimit))throw new ConfigurationError('PLAYBACK_SESSION_UPSTREAM_LIMIT must be 1 or 2.');
 try{new Intl.DateTimeFormat('en',{timeZone:config.timezone});}catch{throw new ConfigurationError('APP_TIMEZONE must be a valid IANA timezone.');}
 if(!/^[A-Z]{3}$/.test(config.currency||''))throw new ConfigurationError('MEMBERSHIP_CURRENCY must be a three-letter currency code.');
 if(config.bootstrapEmail&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.bootstrapEmail.trim()))throw new ConfigurationError('EMAIL must be a valid first-owner approval email when supplied.');
 if(env.PLAYBACK_PRIVATE_KEY_PEM)required('PLAYBACK_PRIVATE_KEY_PEM');else required('PLAYBACK_PRIVATE_KEY_PATH');
 if(env.PLAYBACK_PUBLIC_KEY_PEM)required('PLAYBACK_PUBLIC_KEY_PEM');else required('PLAYBACK_PUBLIC_KEY_PATH');
 try{if(!createPlaybackGrants(config).configured)throw Error();}catch{throw new ConfigurationError('PLAYBACK_PRIVATE_KEY_PATH / PLAYBACK_PUBLIC_KEY_PATH or the corresponding _PEM variables must supply a valid matching pair. Check optional previous-key settings too.');}
 return {valid:true,httpsRequired:!sslipPreview&&!sslipFullTest,migrationsAutomatic:false,clerkDevelopmentKeys:sslipFullTest&&developmentPair,...(sslipPreview?{sslipPreview:true}:{}),...(sslipFullTest?{sslipFullTest:true}:{})};
}
