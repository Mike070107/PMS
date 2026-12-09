import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { PatrolMapSettings, PatrolMapConfigController, PatrolMapProxyController } from './patrol-map-settings';

test('按公司加密保存高德凭据，回读脱敏，空密钥保留，轮换必须成对',async () => {
  const before = process.env.SETTINGS_ENCRYPTION_KEY;
  process.env.SETTINGS_ENCRYPTION_KEY = 'isolated-patrol-test';
  try {
    const rows = new Map();
    const repo = {findOneBy:async({tenantId}:any)=>rows.get(tenantId),upsert:async(row:any)=>rows.set(row.tenantId,row)};
    const service = new PatrolMapSettings({getRepository:()=>repo} as any);
    const config = new PatrolMapConfigController(service);
    const proxy = new PatrolMapProxyController(service);
    const admin = {pages:{patrol:{edit:true},settings:{edit:true}}} as any;
    const actor = {id:2,tenantId:9,role:'staff'};
    const webKey='a'.repeat(32), securityCode='b'.repeat(32);
    const body = {webKey,securityCode};
    await assert.rejects(config.save(actor,{pages:{patrol:{edit:true}}} as any,body),/权限/);
    const saved = await config.save(actor,admin,body);
    assert.deepEqual(saved,{webKey,configured:true,canEdit:true});
    assert.ok(!JSON.stringify(rows.get(9)).includes(securityCode));
    assert.equal((await config.config({...actor,tenantId:10},admin)).configured,false);
    assert.deepEqual(await config.save(actor,admin,{webKey}),saved);
    await assert.rejects(config.save(actor,admin,{webKey:'c'.repeat(32)}),/配套/);
    assert.deepEqual(await service.credentials(9),{webKey,code:securityCode});
    let ticket = '';
    const runtime = await config.runtime(actor,{cookie:(k:string,v:string)=>{ticket=k+'='+v}} as any);
    assert.equal(runtime.webKey,webKey);
    for (const [id,cookies] of [['9',''],['10',ticket]]) {
      await assert.rejects(proxy.forward(id,{headers:{cookie:cookies}} as any,{} as any),/重新打开/);
    }
    await assert.rejects(proxy.forward('9',{headers:{cookie:ticket},params:{0:'unrelated'}} as any,{} as any),/路径无效/);
  } finally {
    if (before === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = before;
  }
});
