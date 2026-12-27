import {ConflictException} from '@nestjs/common';
import type {EntityManager} from 'typeorm';
import type {MisPostingCommand,MisPostingRow} from './mis-posting.util';

interface Bill {action:string;billId:string;collectCents:number;period:string}
export interface Settlement {
  id:string;original:number;amount:number;first_month:string;last_month:string;since:string;until:string;
  command:{amountCents:number;database:string;ownerId?:string;office:string};sync:string;snapshot:Record<string,any>;bills:Bill[];
  community_id:number;house_id:number;plate:string;fee_code:string;cashier:number;method:string;
  collected:string;txn_no:string;registration_id:string;posting_id?:number;
}

export function checkSettlement(r:Settlement,ids:string[],amount:number){
  const s=r.snapshot, review=s.review;
  const bills=r.bills.filter(b=>b.action==='reuse');
  if(s.reversedByTxnNo)throw new ConflictException('停车原单已红冲，请核对红冲记录，不能用原单销账');
  if((s.estimate?.requiresReview||review) && (review?.decision!=='approved'||review.manualAmountCents!==amount||review.endDate!==r.until))
    throw new ConflictException('历史停车收款请核对原审批记录、金额和截止日期，不要再次收款');
  if(r.sync!=='synced'||s.execution?.manualDone||s.execution?.mode!=='on')
    throw new ConflictException('停车已收款，请到办理记录核对停车续期和设备回执，不要再次收款或续期');
  if(!r.since||!r.until||!bills.length||bills.some(b=>b.period<r.since.slice(0,7).replace('-','')||b.period>r.last_month)||
    r.amount!==amount||Number(r.command.amountCents)!==amount||r.until.replace(/-/g,'').slice(0,6)!==r.last_month||
    !s.parking?.systems?.some((p:{database:string})=>p.database===r.command.database)||
    bills.length!==ids.length||new Set(bills.map(b=>b.billId)).size!==ids.length||
    bills.some(b=>!ids.includes(b.billId))||bills.reduce((n,b)=>n+b.collectCents,0)!==amount||
    (r.posting_id!=null&&Number(r.posting_id)!==r.original)||
    (s.parkingMis&&s.parkingMis.requestId!==r.id))
    throw new ConflictException('已有停车收款，请核对车库、截止月和同一申请全部账单，不可重复收款');
}

// A partial overlap must also prevent a second collection. Only an exact set can be settled.
export async function findSettlement(m:EntityManager,tenant:number,house:number,ids:string[],lock=false):Promise<Settlement|null>{
  const rows:Settlement[]=await m.query(`SELECT r.id::text AS id,r.community_id,r.house_id,r.plate,r.registration_id,r.fee_code,r.bills,r.command,
    r.first_month,r.last_month,r.posting_id,t.id AS original,t.txn_no,t.snapshot,t.payment_method AS method,t.created_by AS cashier,
    t.start_date::text AS since,t.end_date::text AS until,t.amount_cents::int AS amount,t.external_sync_status AS sync,
    replace(coalesce(t.snapshot->>'collectionDate',to_char(t.created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD')),'-','') AS collected
    FROM mis_parking_requests r JOIN business_transactions t ON t.tenant_id=r.tenant_id AND t.house_id=r.house_id
    AND t.community_id=r.community_id AND t.service_type='parking_monthly' AND t.status='paid' AND t.amount_cents>0
    AND NOT (t.snapshot ? 'reversedByTxnNo') AND t.snapshot#>>'{parking,plate}'=r.plate
    AND to_char(t.start_date,'YYYYMM')<=r.last_month AND to_char(t.end_date,'YYYYMM')>=r.first_month
    WHERE r.tenant_id=$1 AND r.house_id=$2 AND r.state='ready'
    AND EXISTS(SELECT 1 FROM jsonb_array_elements(r.bills) b WHERE b->>'action'='reuse' AND b->>'billId'=ANY($3::text[]))
    ${lock?'FOR UPDATE OF r,t':''}`,[tenant,house,ids]);
  if(rows.length>1)throw new ConflictException('存在多笔重叠停车收款，请人工核对，禁止再次收款');
  return rows[0]??null;
}

export async function settleReceipt(connector:{inspect:(c:MisPostingCommand)=>Promise<any>;post:(c:MisPostingCommand)=>Promise<any>},command:MisPostingCommand){
  const before=await connector.inspect(command);
  if(before?.state==='synced')return before;
  if(before?.state!=='unpaid')throw new ConflictException('原凭证核验结果不明确，暂不写入');
  const result=await connector.post(command);
  if(result?.state!=='synced'||(await connector.inspect(command))?.state!=='synced')
    throw new ConflictException('原凭证尚未回读确认，请核对原单');
  return result;
}

export function compareParkingBills(command:MisPostingCommand,rows:MisPostingRow[]){
  if(rows.length!==command.bills.length)throw new ConflictException('一通 MIS 账单数量已变化，请人工核对');
  return command.bills.map(b=>{
    const row=rows.find(x=>x.id===b.id);
    if(!row||row.ownerId!==command.ownerId||!command.officeCodes.includes(row.officeCode)||
       row.feeCode!==b.feeCode||row.period!==b.period||Math.abs(Number(row.amount)*100-b.amountCents)>.001||!Number.isFinite(Number(row.amount)))
      throw new ConflictException('一通 MIS 住户、月份或金额不一致，请人工核对');
    const differences:string[]=[];
    if(row.paidAt){
      if(row.paidAt!==command.paidDate)differences.push('收款日期');
      if(row.paymentMethod!==command.paymentMethod)differences.push('收款方式');
      if(row.paymentMethodId!==command.paymentMethodId)differences.push(row.paymentMethodId==null?'缺少收款方式编号':'收款方式编号');
      if(row.collectorName!==command.collectorName)differences.push('收款人');
      if(row.collectorId!==command.collectorId)differences.push(!row.collectorId?'缺少收款人编号':'收款人编号');
      if(row.receiptNo!==command.receiptNo)differences.push(row.receiptNo?'凭证号':'缺少凭证号');
    }
    return {period:b.period,amountCents:b.amountCents,paidAt:row.paidAt,refunded:!!row.refundedAt,differences};
  });
}
