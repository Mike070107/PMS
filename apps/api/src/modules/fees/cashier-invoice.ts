import { ConflictException } from '@nestjs/common';
import type { BusinessTransaction } from '../../entities/business-transaction.entity';
import type { InvoiceItem } from './baiwang-invoice';
import type { MisPostingCommand } from './mis-posting.util';

const projects:Record<string,string>={'01':'物业费','14':'车辆管理费','04':'泊位费','16':'泊位费'};
function periodRanges(periods:string[]) {
  const months=[...new Set(periods)].sort();
  const groups:string[][]=[];
  let previous=-1;
  for(const month of months){
    if(!/^\d{4}(0[1-9]|1[0-2])$/.test(month)) throw new ConflictException('收费记录缺少有效账期');
    const ordinal=Number(month.slice(0,4))*12+Number(month.slice(4));
    if(ordinal!==previous+1)groups.push([]);
    groups[groups.length-1].push(month);
    previous=ordinal;
  }
  return groups.map(range=>range[0]+'-'+range[range.length-1]).join('、');
}
export function cashierCharge(row:BusinessTransaction):{project:string;note:string;billedPeriod?:string;items:InvoiceItem[]} {
  if(row.status!=='paid'||!Number.isSafeInteger(row.amountCents)||row.amountCents<=0)
    throw new ConflictException('仅可为已实收的正额原单开票');
  if(String(row.serviceType)==='access_card'){
    if(!Number.isSafeInteger(row.quantity)||row.quantity<1||row.amountCents%row.quantity!==0)throw new ConflictException('IC卡张数与实收金额不一致');
    return {project:'IC卡',note:'',items:[{feeCode:'access_card',unit:'张',quantity:row.quantity,amountCents:row.amountCents,unitPriceCents:row.amountCents/row.quantity}]};
  }
  const command=(row.snapshot.mis as {command?:MisPostingCommand}|undefined)?.command;
  if(!['mis_property','mis_berth'].includes(row.serviceType)||!command?.bills?.length)throw new ConflictException('无法读取本次收费账单');
  const bills=command.bills,code=bills[0].feeCode,project=projects[code];
  if(!project||bills.some(b=>projects[b.feeCode]!==project||!Number.isSafeInteger(b.amountCents)||b.amountCents<0)||
    bills.reduce((s,b)=>s+b.amountCents,0)!==row.amountCents)throw new ConflictException('收费项目或实收金额与账单不符');
  if(code==='01'){
    // 每条正额应收对应一个计费月，同一含税月价合并，调价分行。
    const counts=new Map<number,number>();
    for(const b of bills)if(b.amountCents)counts.set(b.amountCents,(counts.get(b.amountCents)??0)+1);
    const items=Array.from(counts,([unitPriceCents,quantity])=>({
      feeCode:code,unit:'月',quantity,unitPriceCents,amountCents:unitPriceCents*quantity
    }));
    return {project,note:periodRanges(bills.map(b=>b.period)),items};
  }
  // 04 与 16 对应同一个票面项目，分别使用各自的税务商品映射。
  const amounts=new Map<string,number>();
  for(const b of bills)if(b.amountCents)amounts.set(b.feeCode,(amounts.get(b.feeCode)??0)+b.amountCents);
  const items=Array.from(amounts,([feeCode,amountCents])=>({feeCode,amountCents,quantity:1,unitPriceCents:amountCents,unit:'项'}));
  const billedPeriod=periodRanges(bills.map(b=>b.period));
  // 部分旧泊位费原单只留实收月份，票面默认覆盖全年，不改应收、金额或停车有效期。
  const year=billedPeriod.slice(0,4);
  if(project==='泊位费'&&amounts.size===1&&bills.length===10&&bills.every(b=>b.amountCents>0)&&
      billedPeriod===year+'03-'+year+'12'){
    return {project,note:year+'01-'+year+'12',billedPeriod,items};
  }
  return {project,note:billedPeriod,items};
}
