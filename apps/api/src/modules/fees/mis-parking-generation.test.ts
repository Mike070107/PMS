import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { misParkingMoneyText } from './mis-parking-generation';
for (const [cents, expected] of [[15000,'壹佰伍拾圆整'],[6750,'陆拾柒圆伍角'],[10001,'壹佰圆零壹分'],[1000100,'壹万零壹圆整']] as const) {
  test('生成停车账单金额大写 '+cents,()=>assert.equal(misParkingMoneyText(cents),expected));
}
import { generateParkingMonths, ParkingGeneration } from './mis-parking-generation';

for(const feeCode of ['04','14'] as const) {
  test(feeCode+' 首车满减、特批独立倒排、重复执行复用已生成账单',async()=>{
    for (const decision of [{kind:'ordinary',firstCar:true},{kind:'approved',paidMonths:7}] as const) {
      const rows:{id:string;ownerId:string;period:string;amount:string;paid:null;refunded:null}[]=[];
      const monthCents=feeCode==='04'?15000:6750;
      const c:ParkingGeneration={feeCode,registrationId:'12',ownerId:'31',office:'02',first:'202701',months:12,
        decision,operatorId:'TEST',operatorName:'测试',quotedCents:{}};
      for(let m=1;m<=12;m++)c.quotedCents['2027'+String(m).padStart(2,'0')]=monthCents;
      const query=async(sql:string,p:Record<string,string>)=>{
        if(sql.startsWith('SELECT d.登记ID'))return [{登记ID:'12'}];
        if(sql.includes('FROM dbo.车位收费项目表'))return [{firstMonth:'200701',lastMonth:null,amount:(monthCents/100).toFixed(4)}];
        if(sql.includes('FROM dbo.WYZJ WITH'))return rows;
        if(sql.startsWith('INSERT INTO dbo.WYZJ')){
          rows.push({id:String(rows.length+1),ownerId:'31',period:p.period,amount:p.amount,paid:null,refunded:null});return [];
        }
        throw Error('意外查询');
      };
      const first=await generateParkingMonths(c,query);
      const second=await generateParkingMonths(c,query);
      assert.deepEqual(first,second);
      assert.equal(rows.length,decision.kind==='approved'?7:10);
      assert.equal(rows[0].period,decision.kind==='approved'?'202706':'202703');
      assert.equal(rows.at(-1)?.period,'202712');
    }
  });
}
