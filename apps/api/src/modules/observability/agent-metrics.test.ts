import test from 'node:test';
import assert from 'node:assert/strict';
import { ObservabilityService } from './observability.service';

function fixture() {
  const metrics:any[] = [], logs:any[] = [];
  const repo = (out:any[]) => ({ create: (row:any) => row, save: async (row:any) => out.push(row) }) as any;
  const service = new ObservabilityService(repo(logs),repo(metrics),{} as any,{} as any,{} as any,{} as any,{} as any);
  const send = (patch:Record<string,unknown> = {}) => service.captureRequest({
    method:'POST', path:'/api/v1/access-card-agent/claim', tenantId:null, actorUserId:null,
    statusCode:201, durationMs:15, source:'unknown', result:{task:null}, ...patch,
  });
  return {service, metrics, logs, send};
}

test('同分钟正常空轮询按路径汇总，精确保留次数、总耗时与最大值，不含原文', async () => {
  const {service,metrics,logs,send} = fixture();
  for (let i=0;i<1000;i++) await send({durationMs:i,body:{key:'private'}});
  await send({path:'/api/v1/access-card-agent/heartbeat',result:{ok:true}});
  assert.equal(metrics.length,0);
  await service.onModuleDestroy();
  assert.equal(logs.reduce((n,x)=>n+x.detail.count,0),1001);
  const claims=logs.filter(x=>x.requestPath.endsWith('/claim'));
  assert.equal(claims.reduce((n,x)=>n+x.detail.totalMs,0),499500);
  assert.equal(Math.max(...claims.map(x=>x.detail.maxMs)),999);
  assert.ok(logs.length<=3);
  assert.ok(!JSON.stringify(logs).includes('private'));
});

test('领到任务、错误、慢请求、未知响应、租户、回报及一般请求都保留明细', async () => {
  const {metrics,send}=fixture();
  for(const patch of [{result:{task:{id:1}}},{statusCode:400},{statusCode:500},{durationMs:2000},
    {result:{}},{tenantId:4},{actorUserId:1},{path:'/api/v1/access-card-agent/legacy-history/report'},
    {path:'/api/v1/other/claim'}]) await send(patch);
  assert.equal(metrics.length,9);
});