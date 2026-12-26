import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { FixedBerth1798200000000 } from '../../migrations/1798200000000-FixedBerth';
import { BusinessService } from './business.service';

test('置业泊位只补齐已开通月租的小区，重复执行不覆盖已有单价或启用状态', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE communities(tenant_id int,id int,name text);
      INSERT INTO communities VALUES(1,1,'枫桦景苑一期'),(1,2,'枫桦景苑二期'),(2,1,'其他小区');
      CREATE TABLE business_rules(tenant_id int,community_id int,service_type text,
      name text,billing_unit text,unit_price_cents int,config jsonb,enabled boolean);
      INSERT INTO business_rules VALUES
      (1,1,'parking_monthly','甲','month',5000,'{}',true),
      (1,1,'parking_monthly','乙','month',6000,'{}',true),
      (1,2,'parking_monthly','丙','month',5000,'{}',true),
      (1,2,'parking_monthly','置业泊位','month',16800,'{}',false),
      (2,1,'parking_monthly','普通车','month',1000,'{}',true)`);
    const migration = new FixedBerth1798200000000();
    for (let i=0;i<2;i++) await migration.up({query:(sql:string)=>db.exec(sql)} as any);
    const result = await db.query(`SELECT community_id,unit_price_cents,enabled FROM business_rules WHERE name='置业泊位' ORDER BY community_id`);
    assert.deepEqual(result.rows,[
      {community_id:1,unit_price_cents:15000,enabled:true},
      {community_id:2,unit_price_cents:16800,enabled:false},
    ]);
  } finally { await db.close(); }
});

test('置业泊位保存和试算均禁止满减及自定金额',()=>{
  const service = Object.create(BusinessService.prototype);
  const rule = {name:'置业泊位',serviceType:'parking_monthly',billingUnit:'month',unitPriceCents:15000,
    config:{vehicleClass:'置业泊位',priceMode:'monthly',monthlyPriceCents:16800,discountMonths:2}};
  service.assertRuleShape(rule);
  assert.equal(rule.config.discountMonths,0);
  assert.equal(service.estimateParking(rule,{months:12},1).amountCents,201600);
  assert.throws(()=>service.estimateParking(rule,{months:12,manualAmountCents:10},1),/固定月单价/);
});
