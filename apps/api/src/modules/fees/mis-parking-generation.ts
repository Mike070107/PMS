import { misParkingPeriod } from './mis-parking-period';
import { parkingAmountCents, planParkingBills } from './mis-parking-bill-plan';

export function misParkingMoneyText(cents:number):string {
  if(!Number.isSafeInteger(cents)||cents<0||cents>2147483647) throw new Error('金额超出范围');
  const digits='零壹贰叁肆伍陆柒捌玖';
  const units=['','拾','佰','仟'];
  function group(value:number) {
    let text='',zero=false;
    for(let place=3;place>=0;place--){
      const n=Math.floor(value/10**place)%10;
      if(n){text+=(zero?'零':'')+digits[n]+units[place];zero=false;}
      else if(text)zero=true;
    }
    return text;
  }
  const whole=Math.floor(cents/100),high=Math.floor(whole/10000),low=whole%10000;
  const yuan=(high?group(high)+'万':'')+(high&&low&&low<1000?'零':'')+group(low);
  const jiao=Math.floor(cents/10)%10,fen=cents%10;
  return (yuan||'零')+'圆'+(!jiao&&!fen?'整':(jiao?digits[jiao]+'角':whole&&fen?'零':'')+(fen?digits[fen]+'分':''));
}

export interface ParkingGeneration {
  // Server-side snapshot, resolved after household authorization and approval.
  registrationId:string; ownerId:string; office:string; feeCode:'04'|'14'; first:string; months:number;
  decision:Parameters<typeof misParkingPeriod>[2]; operatorId:string; operatorName:string;
  quotedCents:Record<string,number>;
}

/** 已核实预览过期且本次尚未执行 INSERT，可解除月份占用并重新试算。 */
export class ParkingQuoteChanged extends Error {}

type Query = (sql:string,params:Record<string,string>)=>Promise<Record<string,any>[]>;
/** Must run within one SERIALIZABLE transaction, including the final read-back. */
export async function generateParkingMonths(command:ParkingGeneration,query:Query) {
  const c=command, span=misParkingPeriod(c.first,c.months,c.decision);
  if(![c.registrationId,c.ownerId].every(id=>/^[1-9]\d{0,17}$/.test(id))||
    !['04','14'].includes(c.feeCode)||!c.office||!c.operatorId||!c.operatorName)throw new Error('停车应收身份无效');
  const params={registration:c.registrationId,owner:c.ownerId,office:c.office,fee:c.feeCode,
    first:c.first,last:span.chargeMonths[span.chargeMonths.length-1],operator:c.operatorId,operatorName:c.operatorName};
  const identity=await query(`SELECT d.登记ID FROM dbo.车位申请登记表 d WITH(UPDLOCK,HOLDLOCK)
    JOIN dbo.业主表 z ON z.ZH_ID=d.zh_id AND ISNULL(z.sc,0)=0
    JOIN dbo.室表 s ON s.S_ID=z.S_ID AND ISNULL(s.sc,0)=0 AND s.房屋性质 IN (N'01',N'04')
    JOIN dbo.楼表 l ON l.L_ID=s.L_ID AND l.管理处=d.管理处 AND ISNULL(l.sc,0)=0
    JOIN dbo.员工档案 e ON e.工号=@operator AND e.姓名=@operatorName
    JOIN dbo.设置管理处 g ON g.GYD_DH=d.管理处 AND ISNULL(g.取消,0)=0
    WHERE d.登记ID=CONVERT(numeric(18,0),@registration) AND d.zh_id=CONVERT(numeric(18,0),@owner)
    AND d.管理处=@office AND ISNULL(d.sc,0)=0 AND d.注销日期 IS NULL AND d.zl_id IS NULL
    AND (e.离职日期 IS NULL OR e.离职日期>GETDATE()) AND (g.终止日期 IS NULL OR g.终止日期>GETDATE())
    AND g.对应部门代号 IS NOT NULL AND NOT EXISTS(SELECT 1 FROM dbo.封帐 f WITH(HOLDLOCK)
      WHERE (g.对应部门代号=f.职能部门代号 OR LEFT(g.对应部门代号,LEN(f.职能部门代号)+1)=f.职能部门代号+N'-')
      AND CONVERT(varchar(8),f.封帐日期,112)>=CONVERT(varchar(8),GETDATE(),112))`,params);
  if(identity.length!==1)throw new Error('登记、操作员或管理处封账核验失败');
  const rates=await query(`SELECT CONVERT(varchar(6),开始日期,112) AS firstMonth,CONVERT(varchar(6),终止日期,112) AS lastMonth,
    CONVERT(varchar(50),实收金额,2) AS amount FROM dbo.车位收费项目表 WITH(HOLDLOCK)
    WHERE 登记id=CONVERT(numeric(18,0),@registration) AND 项目代号=@fee`,params);
  const rate=(period:string)=>{
    const found=rates.filter(r=>(!r.firstMonth||r.firstMonth<=period)&&(!r.lastMonth||r.lastMonth>=period));
    if(found.length!==1)throw new Error(period+' 未找到唯一有效费率');
    const cents=parkingAmountCents(found[0].amount);
    if(cents!==c.quotedCents[period])throw new Error(period+' 费率已变化，请重新核对');
    return cents;
  };
  const read=async()=>{
    const rows=await query(`SELECT CONVERT(varchar(30),ZJ_ID) AS id,CONVERT(varchar(30),ZH_ID) AS ownerId,
      ZJ_CNY AS period,CONVERT(varchar(50),ZJ_JE,2) AS amount,ZJ_SKRQ AS paid,ZJ_TKRQ AS refunded
      FROM dbo.WYZJ WITH(UPDLOCK,HOLDLOCK) WHERE DJ_ID=CONVERT(numeric(18,0),@registration)
      AND ZJ_LX=@fee AND ZJ_CNY BETWEEN @first AND @last AND ISNULL(sc,0)=0`,params);
    if(rows.some(row=>row.ownerId!==c.ownerId))throw new Error('车位账单房号归属已变化');
    return planParkingBills(span.chargeMonths,span.coveredMonths,rows.map(row=>({
      id:row.id,period:row.period.trim(),paid:row.paid!=null,refunded:row.refunded!=null,cents:parkingAmountCents(row.amount)
    })),rate);
  };
  const before=await read();
  for(const bill of before){
    if(bill.action==='paid' && Object.prototype.hasOwnProperty.call(c.quotedCents,bill.period)){
      throw new ParkingQuoteChanged(bill.period+' 在预览后已缴费，请重新核对剩余月份和金额');
    }
  }
  for(const bill of before){
    if(bill.action!=='create')continue;
    await query(`INSERT INTO dbo.WYZJ(客户编号,ZL_ID,ZH_ID,DJ_ID,ZJ_JE,ZJ_DX,ZJ_CNY,ZJ_LX,updatedate,CZY_ID)
      SELECT d.客户编号,d.zl_id,d.zh_id,d.登记ID,CONVERT(money,@amount),@words,@period,@fee,GETDATE(),@operator
      FROM dbo.车位申请登记表 d WHERE d.登记ID=CONVERT(numeric(18,0),@registration) AND d.管理处=@office`,
      {...params,amount:(bill.collectCents/100).toFixed(2),words:misParkingMoneyText(bill.collectCents),period:bill.period});
  }
  const result=await read();
  if(result.some(b=>b.action==='create'))throw new Error('停车应收回读不完整');
  return result;
}
