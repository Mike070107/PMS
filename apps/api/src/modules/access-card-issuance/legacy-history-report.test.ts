import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { LegacyHistoryReportDto } from './dto';
import { AccessCardIssuanceService } from './access-card-issuance.service';

test('兼容旧助手失败回报的默认零值，但成功回报仍然禁止序号为零',async()=>{
  for(const result of ['retry','failed','success']){
    const dto=plainToInstance(LegacyHistoryReportDto,{snapshotId:7,result,history:null,issuedCount:0,nextSequence:0});
    const errors=await validate(dto,{whitelist:true,forbidNonWhitelisted:true});
    assert.deepEqual(errors.map(e=>e.property),result==='success'?['nextSequence']:[]);
  }
});

test('历史查询失败退避，保留上次成功快照，正常回报解除等待',async()=>{
  const snapshot:any={id:7,tenantId:3,leaseAgentKey:'test',history:[{sequence:10}],nextSequence:11};
  const ctx:any={authenticateAgent:async()=>({kind:'legacy_sync',agentKey:'test',tenantId:3}),
    legacySnapshotRepo:{findOne:async()=>snapshot,save:async(x:any)=>x}};
  const send=(result:string)=>AccessCardIssuanceService.prototype.reportLegacyHistory.call(ctx,'test','test',
    {snapshotId:7,result,errorMessage:'合成查询失败',nextSequence:result==='success'?1:0} as any);
  const now=Date.now();
  await AccessCardIssuanceService.prototype.reportLegacyHistory.call(ctx,'test','test',
    {snapshotId:7,result:'retry',errorMessage:'房号格式无法识别：测试商铺'} as any);
  assert.equal(snapshot.status,'error');
  assert.equal(snapshot.leaseExpiresAt,null);
  snapshot.leaseAgentKey='test';
  await send('retry');
  assert.equal(snapshot.status,'pending');
  assert.equal(snapshot.nextSequence,11);
  assert.deepEqual(snapshot.history,[{sequence:10}]);
  assert.ok(snapshot.leaseExpiresAt?.getTime()>=now+60000);
  assert.equal(snapshot.leaseAgentKey,null);
  snapshot.leaseAgentKey='test';
  await send('success');
  assert.equal(snapshot.status,'ready');
  assert.equal(snapshot.leaseExpiresAt,null);
  assert.equal(snapshot.lastError,null);
});

test('历史回传允许空批与 500 条，拒绝超限或无效明细', async () => {
  for (const count of [0, 1, 500, 501]) {
    const history = Array.from({length: count}, (_, i) => ({personId: i + 1, personNo: 'test', sequence: i + 1}));
    const dto = plainToInstance(LegacyHistoryReportDto, {snapshotId: 7, result: 'success', history, nextSequence: count + 1});
    assert.deepEqual((await validate(dto)).map(e => e.property), count > 500 ? ['history'] : []);
    if (count === 1) {
      dto.history![0].sequence = 0;
      assert.deepEqual((await validate(dto)).map(e => e.property), ['history']);
    }
  }
});
