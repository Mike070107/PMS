import { BadRequestException, ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { misParkingPeriod } from './mis-parking-period';
import { misParkingMoneyText } from './mis-parking-generation';
import { planParkingBills } from './mis-parking-bill-plan';
import type { MisHouseFilter } from './mis-fees.query';
import type { MisPostingDriver, MisPostingTransaction } from './mis-posting.util';

export interface PropertyRange {houseId:number; first:string; months:number}
export type PropertyScope = PropertyRange & {house:MisHouseFilter; offices:readonly string[]};
type Query = MisPostingTransaction['query'];
type Operator = {collectorId:string; collectorName:string};

export function propertyPeriods(input:PropertyRange, now=new Date()){
  const current=new Date(now.getTime()+8*3600000).toISOString().slice(0,7).replace('-','');
  if(!Number.isSafeInteger(input?.houseId)||input.houseId<1||typeof input.first!=='string'||input.first<current)
    throw new BadRequestException('请选择房号，从本月或未来月份开始生成');
  try{return misParkingPeriod(input.first,input.months,{kind:'ordinary',firstCar:false}).chargeMonths;}
  catch{throw new BadRequestException('请核对开始月份和月数（1 至 60 个月）');}
}

function cents(value:unknown){
  const parts=/^(\d+)(?:\.(\d{1,2})0{0,2})?$/.exec(String(value));
  const amount=parts?Number(parts[1])*100+Number((parts[2]||'').padEnd(2,'0')):NaN;
  if(!Number.isSafeInteger(amount)||amount<0||amount>2147483647)
    throw new ConflictException('物业费金额异常或精度超过分，请核对一通 MIS');
  return amount;
}

async function inspect(scope:PropertyScope,query:Query,locked:boolean){
  const periods=propertyPeriods(scope);
  const {house:h,first}=scope;
  if(!scope.offices.length||!h.buildingNo||!h.roomNo||!h.road)throw new ConflictException('房号或管理处不完整');
  const params:Record<string,string>={road:h.road,lane:h.lane||'',building:h.buildingNo,room:h.roomNo,
    first,last:periods[periods.length-1]};
  const offices=scope.offices.map((office,i)=>{params['office'+i]=office;return '@office'+i});
  const address=h.shop
    ? "((ISNULL(l.地址2,N'')=N'' AND l.地址3=@building AND s.室=@building) OR (l.地址3=N'非居住' AND s.室=@building))"
    : "ISNULL(l.地址2,N'')=@lane AND l.地址3=@building AND s.室=@room";
  const lock=locked?'WITH(UPDLOCK,HOLDLOCK)':'';
  const owners=(await query(`SELECT CONVERT(varchar(30),z.ZH_ID) ownerId,l.管理处 office,s.房屋性质 nature,
    CONVERT(varchar(6),z.开始收费日期,112) billingStart
    FROM dbo.业主表 z ${lock} JOIN dbo.室表 s ON s.S_ID=z.S_ID JOIN dbo.楼表 l ON l.L_ID=s.L_ID
    WHERE l.管理处 IN (${offices.join(',')}) AND l.地址1=@road AND ${address}
    AND z.退户日期 IS NULL AND z.迁出日期 IS NULL AND ISNULL(z.sc,0)=0 AND ISNULL(s.sc,0)=0 AND ISNULL(l.sc,0)=0`,params)).recordset||[];
  if(owners.length!==1||!owners[0].nature)throw new ConflictException('未匹配到唯一有效的 MIS 住户，请核对房号及业主档案');
  const {ownerId,office,nature,billingStart}=owners[0];
  if(!['01','04'].includes(nature))throw new ConflictException('此房屋性质不支持一通 MIS 物业费收款，请核对档案');
  const key={owner:ownerId,office,nature,first,last:params.last};
  const rates=(await query(`SELECT CONVERT(varchar(30),ID) rateId,CONVERT(varchar(50),JE,2) amount,
    CONVERT(varchar(6),StDate,112) starts,CONVERT(varchar(6),终止日期,112) ends
    FROM dbo.WYDJ WHERE ZH_ID=CONVERT(numeric(18,0),@owner) AND DH='01' AND ZL_ID IS NULL
    AND Histroy=0 AND ISNULL(SC,0)=0`,key)).recordset||[];
  const rows=(await query(`SELECT CONVERT(varchar(30),ZJ_ID) id,ZJ_CNY period,CONVERT(varchar(50),ZJ_JE,2) amount,
    ZJ_SKRQ paid,ZJ_TKRQ refunded,ZL_ID leaseId,DJ_ID registrationId,GYD office
    FROM dbo.WYZJ ${lock} WHERE ZH_ID=CONVERT(numeric(18,0),@owner)
    AND ZJ_LX='01' AND ZJ_CNY BETWEEN @first AND @last AND ISNULL(sc,0)=0`,key)).recordset||[];
  if(rows.some(r=>r.leaseId!=null||r.registrationId!=null||r.office!==office))
    throw new ConflictException('原账单归属有差异，请在一通 MIS 核对');
  const bills=rows.map(r=>({id:r.id,period:r.period.trim(),paid:r.paid!=null,refunded:r.refunded!=null,cents:cents(r.amount)}));
  const used:string[]=[];
  let inventory:ReturnType<typeof planParkingBills>;
  try{
    inventory=planParkingBills(periods,[],bills,month=>{
      const active=rates.filter(r=>r.starts&&r.starts<=month&&(!r.ends||r.ends>=month));
      if((billingStart&&billingStart>month)||active.length!==1||!cents(active[0].amount))
        throw new Error(month+' 未找到唯一有效的物业费月标准，请先核对 MIS 收费登记');
      used.push(active[0].rateId);
      return cents(active[0].amount);
    });
  }catch(e){throw new ConflictException(e instanceof Error?e.message:'物业费账单核对失败');}
  const token=createHash('sha256').update(JSON.stringify([scope.houseId,key,used,inventory])).digest('hex');
  return {key,quote:{token,inventory}};
}

export async function previewProperty(scope:PropertyScope,query:Query){
  return (await inspect(scope,query,false)).quote;
}

export async function generateProperty(scope:PropertyScope,token:string,operator:Operator,driver:MisPostingDriver){
  const tx=await driver.begin('SERIALIZABLE');
  try{
    const query=tx.query.bind(tx);
    const {key,quote}=await inspect(scope,query,true);
    if(token!==quote.token)throw new ConflictException('住户、收费标准或账单已变化，请重新核对');
    const missing=quote.inventory.filter(b=>b.action==='create');
    if(!missing.length)throw new ConflictException('没有需要补建的月份，请刷新账单');
    const params={office:key.office,operator:operator.collectorId,operatorName:operator.collectorName};
    const check=await query(`SELECT g.GYD_DH FROM dbo.设置管理处 g JOIN dbo.员工档案 e
      ON e.工号=@operator AND e.姓名=@operatorName WHERE g.GYD_DH=@office AND ISNULL(g.取消,0)=0
      AND (e.离职日期 IS NULL OR e.离职日期>GETDATE()) AND (g.终止日期 IS NULL OR g.终止日期>GETDATE())
      AND g.对应部门代号 IS NOT NULL AND NOT EXISTS(SELECT 1 FROM dbo.封帐 f WITH(HOLDLOCK)
        WHERE (g.对应部门代号=f.职能部门代号 OR LEFT(g.对应部门代号,LEN(f.职能部门代号)+1)=f.职能部门代号+N'-')
        AND CONVERT(varchar(8),f.封帐日期,112)>=CONVERT(varchar(8),GETDATE(),112))`,params);
    if(check.recordset?.length!==1)throw new ConflictException('操作员或管理处封账核验失败，未生成应收');
    const values:Record<string,string>={...key,...params};
    const tuples=missing.map(({period,collectCents},i)=>{
      values['period'+i]=period;
      values['amount'+i]=(collectCents/100).toFixed(2);
      values['words'+i]=misParkingMoneyText(collectCents);
      return `(CONVERT(numeric(18,0),@owner),'01',@period${i},CONVERT(money,@amount${i}),@words${i},@office,@nature,GETDATE(),@operator)`;
    });
    await query(`INSERT INTO dbo.WYZJ (ZH_ID,ZJ_LX,ZJ_CNY,ZJ_JE,ZJ_DX,GYD,FWXZ_DH,updatedate,CZY_ID) VALUES ${tuples.join(',')}`,values);
    const after=await previewProperty(scope,query);
    if(new Set(after.inventory.map(b=>b.billId)).size!==after.inventory.length)
      throw new ConflictException('回读到重复账单编号，已停止生成');
    if(after.inventory.some((b,i)=>{
      const old=quote.inventory[i];
      return !b.billId||b.action!==(old.action==='create'?'reuse':old.action)||b.collectCents!==old.collectCents||
        (old.billId!==null&&b.billId!==old.billId);
    }))throw new ConflictException('新增账单回读不一致，已停止生成，请核对 MIS');
    await tx.commit();
    return {created:missing.length,inventory:after.inventory};
  }catch(error){await tx.rollback().catch(()=>undefined);throw error;}
}
