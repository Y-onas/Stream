import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';

const caddy=process.env.CADDY_PATH||'.tools/caddy/caddy.exe';
test('Coolify forwards seek cancellation even when the old range is waiting for Telegram',{
 skip:!existsSync(caddy),timeout:15000
},async t=>{
 const host='127.0.0.1';
 let active=0;
 const api=http.createServer((req,res)=>{
  if(req.url==='/healthz')return res.end('ready');
  if(active)return res.writeHead(503).end();
  if(['bytes=1000-','bytes=2000-'].includes(req.headers.range)){
   active++;
   res.once('close',()=>active--);
   if(req.headers.range==='bytes=2000-'){
    res.writeHead(206,{'Content-Range':'bytes 2000-5002/5003','Content-Length':3003});
    res.write('abc');
   }
   return;
  }
  res.writeHead(206,{'Content-Range':'bytes 5000-5002/5003','Content-Length':3});
  res.end('abc');
 });
 api.listen(0,host);
 await once(api,'listening');
 t.after(()=>{api.closeAllConnections();api.close();});
 const socket=http.createServer();
 socket.listen(0,host);
 await once(socket,'listening');
 const address=host+':'+socket.address().port;
 await new Promise(resolve=>socket.close(resolve));
 const config=(await readFile('infrastructure/docker/Caddyfile.coolify','utf8'))
  .replace('{$PUBLIC_HOST}',address).replaceAll('api:3000',host+':'+api.address().port)
  .replace('{$API_GATEWAY_TOKEN}','test-token').replace('web:80',host+':'+api.address().port);
 const proxy=spawn(caddy,['run','--config','-','--adapter','caddyfile'],{windowsHide:true,stdio:['pipe','ignore','ignore']});
 t.after(()=>proxy.kill());
 proxy.stdin.end('{\n admin off\n auto_https off\n persist_config off\n}\n'+config);
 const origin='http://'+address;
 for(let n=0;n<100;n++){
  if(proxy.exitCode!==null)assert.fail('Caddy exited during startup');
  try{if((await fetch(origin+'/readyz',{signal:AbortSignal.timeout(500)})).ok)break;}catch{}
  await sleep(50);
 }
 const url=origin+'/api/playback/fixture/stream';
 const old=http.get(url,{headers:{Range:'bytes=1000-'},agent:false});
 old.on('error',()=>{});
 t.after(()=>old.destroy());
 for(let n=0;n<100&&!active;n++)await sleep(20);
 assert.equal(active,1);
 old.destroy();
 for(let n=0;n<100&&active;n++)await sleep(20);
 assert.equal(active,0,'the abandoned request is still occupying a playback lease');
 const opened=http.get(url,{headers:{Range:'bytes=2000-'},agent:false});
 t.after(()=>opened.destroy());
 const [response]=await once(opened,'response');
 await once(response,'data');
 response.destroy();
 for(let n=0;n<100&&active;n++)await sleep(20);
 assert.equal(active,0,'a stalled response body kept its playback lease after a seek');
 const next=await fetch(url,{headers:{Range:'bytes=5000-'},signal:AbortSignal.timeout(2000)});
 assert.equal(next.status,206);
 assert.equal(await next.text(),'abc');
});
