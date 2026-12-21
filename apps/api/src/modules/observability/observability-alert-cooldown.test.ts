import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ObservabilityService } from './observability.service';

/** 只模拟 detectAlerts 依赖的查询/写入，验证 6 小时 cooling 与恢复后重置。 */
test('同一 alert fingerprint 6 小时内只建一次工单，恢复后再次触发才允许新建', async () => {
  const saved: any[] = [];
  let metricRows: any[] = [];
  const makeQb = (rows: () => any[]) => {
    const q: any = {};
    for (const method of ['select', 'addSelect', 'where', 'groupBy', 'addGroupBy', 'orderBy', 'addOrderBy']) q[method] = () => q;
    q.getRawMany = async () => rows();
    return q;
  };
  const logQueue: any[][] = [];
  const logRepo: any = {
    create: (value: any) => value,
    save: async (value: any) => { const row = { ...value, id: saved.length + 1, createdAt: value.createdAt ?? new Date() }; saved.push(row); return row; },
    findOne: async ({ where, order }: any) => {
      const rows = saved.filter((row) => {
        if (where.fingerprint && row.fingerprint !== where.fingerprint) return false;
        if (where.action && row.action !== where.action) return false;
        if (where.createdAt) {
          const cutoff = where.createdAt.value ?? where.createdAt._value ?? where.createdAt;
          if (!(new Date(row.createdAt) > new Date(cutoff))) return false;
        }
        return true;
      });
      rows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      return rows[0] ?? null;
    },
    createQueryBuilder: () => {
      const rows = logQueue.shift() ?? [];
      return makeQb(() => rows);
    },
  };
  const metricRepo: any = { createQueryBuilder: () => makeQb(() => metricRows) };
  const service: any = new ObservabilityService(logRepo, metricRepo, {} as any, {} as any, {} as any, {} as any, {} as any);
  const recentAlertRows = () => {
    const by = new Map<string, any>();
    for (const row of saved.filter((r) => r.action === 'system_alert')) {
      const prev = by.get(row.fingerprint);
      if (!prev || new Date(row.createdAt) > new Date(prev.lastAt)) by.set(row.fingerprint, { tenantId: row.tenantId, fingerprint: row.fingerprint, lastAt: row.createdAt });
    }
    return [...by.values()];
  };
  const run = async (rows: any[]) => { metricRows = rows; logQueue.push([], [], recentAlertRows()); return service.detectAlerts(); };
  const slow = [{ tenantId: '1', source: 'admin-web', requests: '20', errors: '0', slowRequests: '10', recentRequests: '10', recentSlow: '5', slowSpan: '410', avgDurationMs: '2500' }];
  const recovered = [{ tenantId: '1', source: 'admin-web', requests: '20', errors: '0', slowRequests: '0', avgDurationMs: '300' }];

  const incident = { ...slow[0], requests: '336', slowRequests: '5', avgDurationMs: '72', recentRequests: '140', recentSlow: '3', slowSpan: '479.120642' };
  assert.equal((await run([incident])).length, 0, '16:55 样本 5/336 不报警');
  assert.equal((await run([{...slow[0],slowSpan:'15'}])).length,0,'短时跨窗口突发不告警');
  assert.equal((await run([{...slow[0],recentSlow:'0'}])).length,0,'后半段已恢复不告警');
  assert.equal((await run(slow)).length, 1, '首次触发建1条');
  assert.equal(saved.filter((r) => r.action === 'system_alert').length, 1);
  assert.equal((await run(slow)).length, 0, '6小时内同 fingerprint 不重复建单');
  assert.equal(saved.filter((r) => r.action === 'system_alert').length, 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await run(recovered)).length, 0);
  assert.ok(saved.some((r) => r.action === 'system_alert_recovered'), '指标恢复后写恢复标记');
  assert.equal((await run(slow)).length, 1, '恢复后再次触发可以新建');
  assert.equal(saved.filter((r) => r.action === 'system_alert').length, 2);
});

test('已认证助手的重复错误按租户告警，失败回报与打印故障各自去重', async()=>{
  const details=[
    {tenantId:'3',source:'receipt-agent',action:'agent_failure',requestPath:'/api/v1/receipt-print-agent/next',statusCode:500,errors:'12'},
    {tenantId:'3',source:'history-agent',action:'agent_failure',requestPath:'/api/v1/access-card-agent/legacy-history/report',statusCode:400,errors:'4'},
    {tenantId:'4',source:'receipt-agent',action:'agent_failure',errors:'1'},
  ];
  const queue=[[],[],details,[]];
  const qb=()=>{const rows=queue.shift();const q:any={getRawMany:async()=>rows};
    for(const m of ['select','addSelect','where','groupBy','addGroupBy','orderBy','addOrderBy'])q[m]=()=>q;
    return q;};
  const repo:any={createQueryBuilder:qb,findOne:async()=>null,create:(x:any)=>x,save:async(x:any)=>x};
  const svc=new ObservabilityService(repo,repo,{} as any,{} as any,{} as any,{} as any,{} as any);
  const alerts=await svc.detectAlerts();
  assert.deepEqual(alerts.map(a=>a.tenantId),[3,3]);
  assert.match(alerts[0].title,/打印/);
  assert.match(alerts[1].title,/门禁/);
});

test('助手失败仅按可信绑定归属，日志不含凭据、业务原文或私有字段',async()=>{
  const logs:any[]=[];
  const repo:any={create:(v:any)=>v,save:async(v:any)=>logs.push(v)};
  const db:any={query:async(_sql:string,params:any[])=>{assert.ok(!params.includes('synthetic-secret'));return [{tenant_id:8}]}};
  const svc=new ObservabilityService(repo,repo,{} as any,{} as any,db,{} as any,{} as any);
  const fail=(status:number)=>svc.captureAgentFailure('/api/v1/receipt-print-agent/next',status,'Bearer synthetic-secret',undefined,undefined);
  await fail(201); await fail(401); await fail(500);
  assert.equal(logs.length,1);
  assert.equal(logs[0].tenantId,8);
  assert.ok(!JSON.stringify(logs).includes('synthetic-secret'));
  const history = (id?: string) => svc.captureAgentFailure('/api/v1/access-card-agent/legacy-history/report',
    201, 'Bearer synthetic-secret', id, 'retry');
  await history();
  assert.equal(logs.length, 1);
  await history('synthetic-agent');
  assert.equal(logs.length, 2);
  assert.equal(logs[1].source, 'history-agent');
  assert.ok(!JSON.stringify(logs).includes('synthetic-'));
  db.query=async()=>[];
  await fail(500);
  assert.equal(logs.length,2);
});
