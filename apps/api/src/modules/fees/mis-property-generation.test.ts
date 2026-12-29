import test from 'node:test';
import assert from 'node:assert/strict';
import {generateProperty,previewProperty,propertyPeriods} from './mis-property-generation';

const scope={houseId:1,first:'209912',months:3,offices:['01'],house:{road:'示例路',buildingNo:'1',roomNo:'101',lane:'2',shop:false}};
const operator={collectorId:'EX',collectorName:'测试'};
function fixture(){
  const events:string[]=[];
  const rows:any[]=[{id:'1',period:'209912',amount:'80.0000',paid:1,office:'01'},{id:'2',period:'210001',amount:'88.5000',office:'01'}];
  const rates=[{rateId:'42',starts:'209910',amount:'88.5000'}];
  let fail=false;
  async function query(sql:string,p:any){
    if(sql.includes('FROM dbo.业主表'))return {recordset:[{ownerId:'3',office:'01',nature:'01'}]};
    if(sql.includes('FROM dbo.WYDJ'))return {recordset:rates};
    if(sql.includes('FROM dbo.WYZJ')){if(events.length===1)assert.match(sql,/UPDLOCK,HOLDLOCK/);return {recordset:rows};}
    if(sql.includes('FROM dbo.设置管理处'))return {recordset:[{}]};
    assert.match(sql,/INSERT INTO dbo.WYZJ/);assert.equal(p.period0,'210002');assert.equal(p.amount0,'88.50');
    assert.equal(p.period1,undefined);events.push('insert');
    if(!fail)rows.push({id:'3',period:p.period0,amount:p.amount0,office:'01'});
    return {};
  }
  const driver={async begin(level:string){events.push(level);return {query,async commit(){events.push('commit')},async rollback(){events.push('rollback')}}}};
  return {query,events,rows,rates,driver,failRead:()=>{fail=true}};
}
test('北京时间跨年，月数和历史月份校验',()=>{
  assert.deepEqual(propertyPeriods(scope,new Date('2026-12-29')),['209912','210001','210002']);
  for(const months of [0,1.2,61])assert.throws(()=>propertyPeriods({...scope,months}));
  assert.throws(()=>propertyPeriods({...scope,first:'202612'},new Date('2026-12-31T16:00Z')));
});
test('跨年按分试算，已缴跳过、未缴复用、只补缺月，重复提交不写',async()=>{
  const f=fixture(),q=await previewProperty(scope,f.query);
  assert.deepEqual(q.inventory.map(b=>b.action),['paid','reuse','create']);
  const result=await generateProperty(scope,q.token,operator,f.driver);
  assert.equal(result.created,1);assert.deepEqual(result.inventory.map(b=>b.billId),['1','2','3']);
  await assert.rejects(generateProperty(scope,q.token,operator,f.driver),/已变化/);
  assert.deepEqual(f.events,['SERIALIZABLE','insert','commit','SERIALIZABLE','rollback']);
});
test('账期重复、退款、费率冲突、预览过期或回读缺失均中止',async()=>{
  for(const change of ['duplicate','refund','rate','paid','read']){
    const f=fixture(),q=await previewProperty(scope,f.query);
    if(change==='duplicate')f.rows.push(f.rows[0]);
    if(change==='refund')f.rows[0].refunded=1;
    if(change==='rate')f.rates.push(f.rates[0]);
    if(change==='paid')f.rows[1].paid=1;
    if(change==='read')f.failRead();
    await assert.rejects(generateProperty(scope,q.token,operator,f.driver));
    assert.equal(f.events.includes('insert'),change==='read');assert.equal(f.events.at(-1),'rollback');
  }
});
