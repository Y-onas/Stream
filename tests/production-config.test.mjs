import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {validateProductionEnvironment,ConfigurationError} from '../services/api/src/production-config.mjs';
import {migrationDatabaseUrl} from '../services/api/src/config.mjs';
const pair=generateKeyPairSync('rsa',{modulusLength:2048});
function fixture(){return{env:{DATA_BASE_URL:'postgresql://fixture:fixture@db.example.test/hub?sslmode=verify-full',PUBLIC_ORIGIN:'https://hub.example.test',STREAM_ORIGIN:'http://stream-go:8080',STREAM_SERVICE_TOKEN:'stream-'+ 'a'.repeat(40),API_GATEWAY_TOKEN:'gateway-'+ 'b'.repeat(40),PLAYBACK_PRIVATE_KEY_PATH:'fixture-private.pem',PLAYBACK_PUBLIC_KEY_PATH:'fixture-public.pem'},config:{adminOrigin:'https://hub.example.test',clerkPublishableKey:'pk_live_fixture',clerkSecretKey:'sk_live_fixture',currency:'ETB',timezone:'Africa/Nairobi',sessionUpstreamLimit:2,playbackPrivateKey:pair.privateKey.export({type:'pkcs8',format:'pem'}),playbackPublicKey:pair.publicKey.export({type:'spki',format:'pem'})}};}
test('production preflight validates secrets/origins/keys without contacting a database',()=>{const{env,config}=fixture();assert.deepEqual(validateProductionEnvironment(env,config),{valid:true,httpsRequired:true,migrationsAutomatic:false,clerkDevelopmentKeys:false});assert.equal(migrationDatabaseUrl(undefined,undefined),undefined);});
test('Coolify automatically previews sslip.io and requires Clerk keys on a custom domain',()=>{
 const {env,config}=fixture();
 delete config.clerkPublishableKey;
 delete config.clerkSecretKey;
 env.HUB_SSLIP_PREVIEW='auto';
 assert.throws(()=>validateProductionEnvironment(env,config),/CLERK_PUBLIC_KEY/);
 env.HUB_SSLIP_PREVIEW='1';
 assert.throws(()=>validateProductionEnvironment(env,config),/HUB_SSLIP_PREVIEW/);
 env.PUBLIC_ORIGIN=config.adminOrigin='https://hub.192.0.2.1.sslip.io';
 assert.equal(validateProductionEnvironment(env,config).sslipPreview,true);
 env.HUB_SSLIP_PREVIEW='auto';
 assert.equal(validateProductionEnvironment(env,config).sslipPreview,true);
 delete env.HUB_SSLIP_PREVIEW;
 assert.throws(()=>validateProductionEnvironment(env,config),/CLERK_PUBLIC_KEY/);
});
test('sslip.io full test mode is opt-in and accepts only Clerk development keys',()=>{
 const {env,config}=fixture();
 env.HUB_SSLIP_PREVIEW='auto';
 env.HUB_SSLIP_FULL_TEST='1';
 assert.throws(()=>validateProductionEnvironment(env,config),/HUB_SSLIP_FULL_TEST/);
 env.PUBLIC_ORIGIN=config.adminOrigin='https://hub.192.0.2.1.sslip.io';
 assert.throws(()=>validateProductionEnvironment(env,config),/Clerk development instance/);
 config.clerkPublishableKey='pk_test_fixture';
 config.clerkSecretKey='sk_test_fixture';
 assert.deepEqual(validateProductionEnvironment(env,config),{valid:true,httpsRequired:false,migrationsAutomatic:false,clerkDevelopmentKeys:true,sslipFullTest:true});
 config.clerkPublishableKey=config.clerkSecretKey='';
 assert.equal(validateProductionEnvironment(env,config).sslipFullTest,true);
});
test('production preflight reports field names without echoing invalid values',async t=>{
 for(const [name,edit]of [
  ['DATA_BASE_URL',f=>delete f.env.DATA_BASE_URL],
  ['DATA_BASE_URL',f=>f.env.DATA_BASE_URL='secret-input'],
  ['DATA_BASE_URL',f=>f.env.DATA_BASE_URL='postgresql://fixture:secret-input@external.test/hub?sslmode=disable'],
  ['PUBLIC_ORIGIN',f=>f.env.PUBLIC_ORIGIN='http://secret-input.test'],
  ['ADMIN_ORIGIN',f=>f.config.adminOrigin='https://secret-input.test/path'],
  ['STREAM_ORIGIN',f=>f.env.STREAM_ORIGIN='http://user:secret-input@stream-go'],
  ['STREAM_SERVICE_TOKEN',f=>f.env.STREAM_SERVICE_TOKEN='secret-input'],
  ['API_GATEWAY_TOKEN',f=>f.env.API_GATEWAY_TOKEN=f.env.STREAM_SERVICE_TOKEN],
  ['CLERK_PUBLIC_KEY',f=>f.config.clerkPublishableKey='secret-input'],
  ['CLERK_PUBLIC_KEY',f=>f.config.clerkPublishableKey='pk_test_fixture'],
  ['CLERK_SECRET_KEY',f=>f.config.clerkSecretKey='secret-input'],
  ['CLERK_SECRET_KEY',f=>f.config.clerkSecretKey='sk_test_fixture'],
  ['API_PORT',f=>f.env.API_PORT='secret-input'],
  ['DATABASE_POOL_MAX',f=>f.env.DATABASE_POOL_MAX='secret-input'],
  ['PLAYBACK_SESSION_UPSTREAM_LIMIT',f=>f.config.sessionUpstreamLimit=0],
  ['APP_TIMEZONE',f=>f.config.timezone='secret-input'],
  ['MEMBERSHIP_CURRENCY',f=>f.config.currency='secret-input'],
  ['EMAIL',f=>f.config.bootstrapEmail='secret-input'],
  ['PLAYBACK_PRIVATE_KEY_PATH',f=>f.config.playbackPrivateKey='secret-input']
 ])await t.test(name,()=>{const f=fixture();edit(f);assert.throws(()=>validateProductionEnvironment(f.env,f.config),error=>error instanceof ConfigurationError&&error.message.includes(name)&&!error.message.includes('secret-input'));});
});

test('database TLS validation uses the driver effective host and TLS options',()=>{
 for(const url of [
  'postgresql://fixture:secret-input@localhost/hub?host=external.test&sslmode=disable',
  'postgresql://fixture:secret-input@external.test/hub?ssl=true&sslmode=disable',
  'postgresql://fixture:secret-input@external.test/hub?sslmode=disable&ssl=true',
  'postgresql://fixture:secret-input@localhost/hub?host=localhost&host=external.test&sslmode=disable',
  'postgresql://fixture:secret-input@external.test/hub?ssl=0'
 ]){
  const f=fixture();f.env.DATA_BASE_URL=url;
  assert.throws(()=>validateProductionEnvironment(f.env,f.config),error=>error instanceof ConfigurationError&&error.message.includes('DATA_BASE_URL')&&!error.message.includes('secret-input'));
 }
 for(const url of [
  'postgresql://fixture:fixture@external.test/hub?sslmode=require',
  'postgresql://fixture:fixture@external.test/hub?ssl=true',
  'postgresql://fixture:fixture@localhost/hub?host=external.test&sslmode=verify-full',
  'postgresql://fixture:fixture@localhost/hub?sslmode=disable',
  'postgresql://fixture:fixture@127.0.0.1/hub?sslmode=disable',
  'postgresql://fixture:fixture@external.test/hub?host=localhost&sslmode=disable'
 ]){const f=fixture();f.env.DATA_BASE_URL=url;assert.equal(validateProductionEnvironment(f.env,f.config).valid,true);}
});
