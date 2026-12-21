import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {createBridge} from './api-switch-bridge.mjs';

async function listen(server,port=0){
  server.listen(port,'127.0.0.1');
  await once(server,'listening');
  return server.address().port;
}
async function close(server){
  if (!server.listening) return;
  await new Promise(resolve=>server.close(resolve));
}
function request(port,method='GET'){
  return new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port,path:'/api/v1/test',agent:false,method,timeout:3000},res=>{
      let text='';
      res.on('data',chunk=>text+=chunk);
      res.on('end',()=>resolve(text));
    });
    req.on('error',reject);
    req.on('timeout',()=>req.destroy(Error('timeout')));
    req.end(method==='POST'?'one':'');
  });
}

test('单实例停机切换及回退时，等待中的读写请求各交付一次',async t=>{
  let writes=0;
  const api=version=>http.createServer(async(req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    if (req.method==='POST' && body==='one') writes++;
    res.end(version);
  });
  let active=api('old');
  const port=await listen(active);
  const bridge=createBridge({port,retryMs:20,waitMs:2400});
  const entry=await listen(bridge);
  t.after(async()=>{await close(active);await close(bridge)});
  assert.equal(await request(entry),'old');
  for (const version of ['new','old']){
    await close(active);
    const pending=Promise.all(Array.from({length:12},(_,i)=>request(entry,i%2?'GET':'POST')));
    await sleep(350);
    active=api(version);
    await listen(active,port);
    assert.deepEqual(await pending,Array(12).fill(version));
  }
  assert.equal(writes,12);
});

test('处理后断线不重新发送，等待超时或满载时不中继',async t=>{
  let count=0;
  const api=http.createServer((req)=>{count++;req.socket.destroy()});
  const port=await listen(api);
  const bridge=createBridge({port,retryMs:20,waitMs:220,maxPending:1});
  const entry=await listen(bridge);
  t.after(async()=>{await close(api);await close(bridge)});
  await assert.rejects(request(entry,'POST'),{code:'ECONNRESET'});
  await sleep(80);
  assert.equal(count,1);
  await close(api);
  const first=assert.rejects(request(entry,'POST'),{code:'ECONNRESET'});
  await sleep(40);
  await assert.rejects(request(entry,'POST'),{code:'ECONNRESET'});
  await first;
  await listen(api,port);
  await sleep(120);
  assert.equal(count,1);
});
