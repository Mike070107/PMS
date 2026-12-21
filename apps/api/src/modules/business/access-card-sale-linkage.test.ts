import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BusinessController } from './business.controller';
import { BusinessService } from './business.service';

import { BusinessTransaction } from '../../entities';

const user = { id: 9, tenantId: 1, role: 'tenant_admin' } as any;
const access = { scopeAll: true } as any;
const dto = { serviceType:'access_card', ruleId:4, houseId:5, quantity:2, workstationId:'fixture',
  cardPaymentKey:'00000000-0000-4000-8000-000000000001', expectedAmountCents:4000 };

function fixture(issuance?: {create: (...args:any[])=>Promise<any>}) {
  const saved:any[]=[];
  const records={findOneBy:async()=>null,create:(r:any)=>r,save:async(r:any)=>{saved.push(r);return {...r,id:1};}};
  const manager={query:async()=>[],getRepository:(entity:any)=>entity===BusinessTransaction?records:{create:(r:any)=>r,save:async()=>{}}};
  const service=Object.assign(Object.create(BusinessService.prototype),{
    issuance,txnRepo:{manager:{transaction:(fn:any)=>fn(manager)}},estimate:async()=>({amountCents:4000,quantity:2}),
    findRule:async()=>({id:4,name:'门禁卡'}),houseRepo:{findOne:async()=>({id:5,buildingId:1})},
    buildingRepo:{findOne:async()=>({communityId:1})},execution:{initialFor:()=>({status:'manual'})},
  });
  return {service,saved,manager};
}

test('收银正式入口将同一事务创建的发卡批次关联到办理记录', async()=>{
  const calls:any[][]=[];
  const {service,manager}=fixture({create:async(...args)=>{calls.push(args);return {id:77};}});
  const row=await service.complete(dto,user,access);
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0],[{houseId:5,quantity:2,extraBuildingIds:[],workstationId:'fixture',standardResourceId:undefined,
    idempotencyKey:'sale-'+row.txnNo},user,access,manager]);
  assert.equal(row.targetType,'access_card_batch');
  assert.equal(row.targetId,77);
  assert.deepEqual(row.snapshot.cardIssue,{batchId:77,quantity:2,workstationId:'fixture',error:null});
});

test('零元发卡明确确认后直接关联工作站，不计支付方式、不预留发票，重试复用同一笔',async()=>{
  const issued:any[]=[];const previews:number[]=[];
  const {service,saved,manager}=fixture({create:async(...args)=>{issued.push(args);return {id:82};}});
  service.estimate=async()=>({amountCents:0,quantity:2});
  const controller=new BusinessController(service,{} as any,{dispatchPreview:(id:number)=>previews.push(id)} as any);
  const input={...dto,free:true,expectedAmountCents:0} as any;
  await assert.rejects(controller.complete({...input,free:false},user,access),/零元发卡/);
  await assert.rejects(controller.complete({...input,expectedAmountCents:undefined},user,access),/零元发卡/);
  const row=await controller.complete(input,user,access);
  assert.equal(row.amountCents,0);assert.equal(row.paymentMethod,null);assert.equal(row.invoiceStatus,'not_required');
  assert.equal((row.snapshot.cardIssue as any).batchId,82);assert.equal(row.remark,'零元发卡');
  (manager.getRepository(BusinessTransaction) as any).findOneBy=async()=>row;
  const replay=await controller.complete(input,user,access);
  assert.equal(replay.txnNo,row.txnNo);assert.equal(saved.length,1);assert.equal(issued.length,1);
  assert.equal(issued[0][0].workstationId,'fixture');assert.equal(issued[0][0].quantity,2);assert.deepEqual(previews,[]);
});

test('不能把付费规则改成零元发卡',async()=>{
  const {service,saved}=fixture({create:async()=>{throw Error('不能创建任务')}});
  await assert.rejects(service.complete({...dto,free:true,expectedAmountCents:0,remark:'测试'},user,access),/不适用于|已变化/);
  assert.equal(saved.length,0);
});

test('门禁卡正额实收提交后独立准备预览，赠卡和收款失败不触发',async()=>{
  const calls:number[]=[];
  const {service}=fixture({create:async()=>({id:77})});
  const controller=new BusinessController(service,{} as any,{
    dispatchPreview:(id:number)=>calls.push(id)
  } as any);
  const paid=await controller.complete(dto as any,user,access);
  assert.deepEqual(calls,[paid.id]);
  service.complete=async()=>({...paid,amountCents:0});
  await controller.complete(dto as any,user,access);
  service.complete=async()=>({...paid,serviceType:'parking_monthly'});
  await controller.complete(dto as any,user,access);
  service.complete=async()=>{throw Error('模拟保存失败')};
  await assert.rejects(controller.complete(dto as any,user,access),/模拟保存失败/);
  assert.deepEqual(calls,[paid.id]);
});

test('路由未配置时收银返回建批次失败原因，未产生收费流水', async()=>{
  const {service,saved}=fixture({create:async()=>{throw Error('尚未配置门禁路由');}});
  await assert.rejects(service.complete(dto,user,access),/尚未配置门禁路由/);
  assert.equal(saved.length,0);
});

test('发卡服务未接入时保留失败结果，不生成收费流水或占位卡号', async()=>{
  const {service,saved}=fixture();
  await assert.rejects(service.complete(dto,user,access),/发卡服务尚未就绪/);
  assert.equal(saved.length,0);
});
