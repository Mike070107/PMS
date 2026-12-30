type PeriodBill = {period:string;amountCents:number};
const shanghaiMonth = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit'});
export function billingMonth(){
  return shanghaiMonth.format(new Date()).replace('-','');
}
export function currentOrFuture(period:string,month:string){
  return /^\d{4}(0[1-9]|1[0-2])$/.test(period) && period>=month;
}

export function annualReview(bills:PeriodBill[]){
  const currentYear=billingMonth().slice(0,4);
  const groups=new Map<string,{count:number;cents:number}>();
  for(const bill of bills){
    const year=bill.period?.slice(0,4) || '未知';
    const group=groups.get(year)??{count:0,cents:0};
    group.count++;
    group.cents+=bill.amountCents;
    groups.set(year,group);
  }
  if(!groups.size || (groups.size===1 && groups.has(currentYear)))return '';
  return [...groups].sort(([a],[b])=>a.localeCompare(b))
    .map(([year,g])=>year+'年 '+g.count+' 笔 ¥'+(g.cents/100).toFixed(2)).join('，');
}
