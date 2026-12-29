import CounterGlyph from '@/components/cashier/CounterGlyph';
import ToneIcon from '@/components/ToneIcon';
import '@/styles/fee-desk.css';
import InvoicePickup from '@/components/cashier/InvoicePickup';
import {ReceiptSteps,paymentSteps,type PaymentProof,type Step} from '@/components/cashier/ReceiptProgress';
import CashierInvoice,{rejectionText} from '@/components/cashier/CashierInvoice';
import RecordInvoice from '@/components/cashier/RecordInvoice';
import ParkingRequestRows from '@/components/cashier/ParkingRequestRows';
import { formatBeijingDateTime } from '@pms/shared-types';
import {useEffect,useRef,useState} from 'react';
import {request} from '@pms/api-client';import {useNavigate,useSearchParams} from 'react-router-dom';import {useSession} from '@/lib/auth';
import {dayjs,money,payLabel} from '@/lib/format';import DateInput from '@/components/DateInput';import Icon from '@/components/Icon';
import '@/styles/records-detail.css';
import '@/styles/access-door.css';
import ParkingReversalSheet from '@/components/ParkingReversalSheet';

/** 后端 detail（api-followups 新增）：业务明细；未上线时下面所有字段都按可选处理。 */
interface ParkingOperationDetail {
  showSpace?:boolean;spaceNo?:string|null;key?:string|null;systemLabel?:string|null;action?:string|null;previousEndDate?:string|null;targetEndDate?:string|null;
  status?:string|null;operationId?:number|null;note?:string|null;plannedPreviousEndDate?:string|null;plannedTargetEndDate?:string|null;
}
interface TxnDetail {
  parkingMisStatus?:string;
  parking?:PaymentProof['parking'];
  prints?:Array<{kind:string;state:string;job?:number;requestedAt:string;receivedAt?:string}>;
  mis?:{project?:string;bills:{period:string;amountCents:number}[];action?:string;startedAt?:string;finishedAt?:string;
    writeStartedAt?:string;writeFinishedAt?:string;writeStatus?:string;attempts:number;error?:string;receiptNo?:string}|null;
  manualPricing?:{standard:number|null;approvedAmount:number|null;received:number|null;reason:string|null;decision:string|null;
    requestedBy:string|null;decidedBy:string|null;requestedAt:string|null;decidedAt:string|null;decisionReason:string|null};
  tasks?:ParkingEvent[];
  parkingOperations?:ParkingOperationDetail[];
  execution?:{status?:string|null;mode?:string|null;finishedAt?:string|null;lastError?:string|null;operationId?:number|null;manualDone?:{at?:string|null;note?:string|null}|null}|null;
  plateNo?: string | null; periodFrom?: string | null; periodTo?: string | null;
  amountCents?: number | null; paidAt?: string | null;
  operatorName?: string | null; paymentMethod?: string | null;
  serviceType?: string | null; extra?: Record<string, unknown> | null;
  /** 门禁卡收费：真实发卡批次与逐节点时间线（服务端按 access_card_issue_events 回传）。 */
  cardIssue?: { phase?:string;targets?:string[];batchId: number | null; quantity: number | null; error: string | null;
    events: Array<{ step: string; status: string; message: string | null; at: string;station?:string|null;sequence?:number|null;buildings?:{name:string;status:string;databaseWritten:boolean}[] }> } | null;
}
interface ParkingEvent {
 taskId?:number; historyId?:number; timeBasis?:string; kind:string; database?:string; status:string; verified?:boolean; remaining?:number;
 requestedAt?:string; completedAt?:string; refund?:string; depositRefund?:string; plate?:string; newPlate?:string; deviceVerification?:string; retryChannels?:number[];
 before?:{spaceNo?:string;startDate?:string;endDate?:string;garages?:string[]}; garages?:string[]; garageNumbers?:Record<string,string>;
}
const actions:Record<string,string>={delete_vehicle:'注销车辆',add_vehicle:'新增车辆',renew_vehicle:'车辆续期',change_plate:'变更车牌',rebind_owner:'变更绑定用户',update_garages:'调整车库授权',update_vehicle_type:'修改车辆类型',download_vehicle:'下发设备',sync_vehicle_info:'同步车辆资料',owner_info_update:'更新住户资料'};
const taskStates:Record<string,string>={review:'待审核',approved:'已审核',observed:'旧库变更记录',completed:'已完成',failed:'失败',cancelled:'已取消',pending:'待执行',running:'执行中'};
const garages:Record<string,string>={main:'二期大车库',civil:'人防车库',phase1:'一期地面车库',phase2:'二期地面车库'};
const CARD_STEP_CN:Record<string,string>={created:'建立发卡任务',card_inspect:'识别卡片',card_resume:'原卡续办',card_review:'原卡只读复核',card_write:'写入实卡',card_retired:'注销门禁卡',card_retry:'换卡验卡',legacy_sync:'捷顺门禁系统写入',access_db:'二期门禁系统写入',access_grant:'楼栋门禁权限下发',access_retry:'手动重试下发',access_retry_auto:'离线自动重试'};
const CARD_STEP_STATUS_CN:Record<string,string>={succeeded:'成功',failed:'失败',waiting:'等待重试',started:'执行中',unknown:'结果待核对'};
interface Txn{standaloneCard?:boolean;invoicePreviewAt?:string;invoicePreviewFailedAt?:string;invoiceSubmitAt?:string;invoiceResultAt?:string;invoiceOutcome?:string;invoiceReason?:string;invoiceVerifiedAt?:string;invoiceState?:string|null;invoiceNumber?:string|null;operation?:ParkingEvent;id:number;txnNo:string;serviceType:string;status:string;amountCents:number;paymentMethod:string|null;createdAt:string;collectionDate?:string;externalSyncStatus:string;address?:string;plateNo?:string;cashier?:string;detail?:TxnDetail|null;canReverse?:boolean;reversedByTxnNo?:string|null;reversal?:{originalTxnNo:string;reason:string;reviewValidity?:boolean}|null;}
function backdatedCollection(t: Pick<Txn,'collectionDate'|'createdAt'>) {
  return t.collectionDate && t.collectionDate !== formatBeijingDateTime(t.createdAt, 'YYYY-MM-DD') ? t.collectionDate : null;
}
interface Ledger{rows:Txn[];total:number;page:number;pageSize:number;summary:{paidCents:number;refundedCents:number;netCents:number;freeCount:number;syncedCount:number};}
type Filter=''|'parking_monthly'|'access_card'|'mis_property'|'mis_berth'|'free'|'refunded';
type DetailItem={label:string;value:string};
const LABEL:Record<string,string>={parking_monthly:'停车续期',access_card:'门禁卡',mis_property:'物业费',mis_berth:'泊位费'};
const syncLabel=(s:string)=>({synced:'已写入并回读',mis_queued:'等待MIS销账',mis_running:'MIS销账中',mis_checking:'原凭证核验中',mis_unknown:'结果未知 · 先核原单',mis_manual:'原单待人工核查',mis_failed:'MIS未完成',queued:'等待执行',running:'执行中',retry:'等待重试',failed:'执行失败',manual:'需人工',dry_run:'演练未写入',mocked:'未接自动同步',review:'待审批',awaiting_docs:'等待资料',rejected:'审批未通过'} as Record<string,string>)[s]||'核验状态未确认';
/** 普通用户只展示业务白名单字段，不倾倒内部键名/对象。执行证据另按系统展示。 */
const EXTRA_LABEL:Record<string,string>={
  unitPriceCents:'单价',standardAmountCents:'标准应收',manualAmountCents:'人工核定',requestedBy:'申请人',decidedBy:'审批人',requestedAt:'申请时间',decidedAt:'审批时间',decision:'审批结果',
  previousVehicleClass:'原收费类别', chargedVehicleClass:'本次收费类别', legacyStartDate:'本次指定旧库开始日期',
  plateNo:'车牌', periodFrom:'原到期时间', periodTo:'新到期时间', spaceNo:'车位编号', parkingSpaceNo:'车位编号', berthNo:'车位编号', parkingNo:'车位编号',
  cardNo:'卡号', icCardNo:'IC 卡号', wgCardNo:'WG 卡号', cardNumber:'卡号', validTo:'有效期', endDate:'有效期',
  operatorName:'操作人', paymentMethod:'收款方式', amountCents:'金额', paidAt:'收款时间', serviceType:'业务类型',
  communityName:'小区', buildingNo:'楼栋', roomNo:'房号', reason:'原因', note:'备注', quantity:'数量', months:'月数', remark:'说明',
  vehicleClass:'计费类别',ruleName:'缴费规则',periodStart:'计价起始日',periodEnd:'计价测算到期日',newVehicle:'办理事项',cards:'门禁卡号',
};
const CURRENCY_KEYS=new Set(['standardAmountCents','unitPriceCents','manualAmountCents','amountCents','paidCents','refundedCents','netCents']);
const DATE_KEYS=new Set(['requestedAt','decidedAt','paidAt','createdAt','periodFrom','periodTo','validTo','endDate']);
const blank=(v:unknown)=>v===null||v===undefined||v===''?'—':String(v);
function detailValue(key:string,value:unknown):string{
  if(value===null||value===undefined||value==='')return '当时未记录';
  if(CURRENCY_KEYS.has(key)&&Number.isFinite(Number(value)))return money(Number(value)/100);
  if(DATE_KEYS.has(key)){
    const text=String(value);
    const parsed=dayjs(text);
    return parsed.isValid()?(/^\d{4}-\d{2}-\d{2}$/.test(text)?text:formatBeijingDateTime(text,'YYYY-MM-DD HH:mm')):text;
  }
  if(key==='serviceType')return LABEL[String(value)]||String(value);
  if(key==='newVehicle')return value===true?'新办车牌':'停车续期';
  if(key==='cards'&&Array.isArray(value))return value.map(c=>c&&typeof c.cardNo==='string'?c.cardNo:'').filter(Boolean).join('、')||'未记录卡号';
  if(typeof value==='object')return '—';
  return String(value);
}
function payText(value:string|null|undefined){const text=blank(value);return text==='—'?'—':payLabel(text);}
/** 收款/计价信息与停车系统执行记录分开，未知内部字段不直接面向用户。 */
function detailItems(t:Txn):{items:DetailItem[];extra:Array<DetailItem&{key:string}>}{
  const d=t.detail||{};
  const extra=d.extra&&typeof d.extra==='object'?d.extra:{};
  if(t.standaloneCard) return {items:[
    {label:'关联地址',value:blank(t.address)}, {label:'经办人',value:blank(t.cashier)},
    {label:'办理时间',value:formatBeijingDateTime(t.createdAt,'YYYY-MM-DD HH:mm:ss')},
  ],extra:[]};
  const used=new Set<string>();
  const pick=(key:string,label:string,value:unknown)=>{used.add(key);return {label,value:detailValue(key,value)};};
  const items:DetailItem[]=[];
  if(t.serviceType==='parking_monthly'){
    items.push(pick('plateNo','车牌',d.plateNo??t.plateNo));
    if(!t.reversal){
      items.push(pick('periodFrom','原到期日（收款快照）',extra.newVehicle===true?'新办，无原到期日':d.periodFrom));
      items.push(pick('periodTo','办理目标到期日',d.periodTo));
    }
    items.push({label:'关联地址',value:blank(t.address)});
    const space=extra.spaceNo??extra.parkingSpaceNo??extra.berthNo??extra.parkingNo;
    if(space&&!d.parkingOperations?.some(op=>op.spaceNo))items.push(pick('spaceNo','车位编号',space));
  }else if(t.serviceType==='access_card'){
    items.push(pick('cardNo','卡号',extra.cardNo??extra.icCardNo??extra.wgCardNo??extra.cardNumber));
    items.push(pick('validTo','有效期',extra.validTo??extra.endDate??d.periodTo));
  }
  items.push({label:'业务类型',value:t.reversal?'停车红冲':t.detail?.extra?.newVehicle===true?'新办车牌':t.detail?.mis?.project||LABEL[d.serviceType||t.serviceType]||blank(d.serviceType||t.serviceType)});
  items.push({label:t.reversal?'冲销金额':'实收金额',value:detailValue('amountCents',d.amountCents??t.amountCents)});
  items.push({label:'收款方式',value:payText(d.paymentMethod??t.paymentMethod)});
  items.push({label:'操作人',value:blank(d.operatorName??t.cashier)});
  const collectionDate=backdatedCollection(t);
  if(collectionDate)items.push({label:'收费日期',value:collectionDate});
  items.push({label:collectionDate||zeroCard(t)?'登记时间':'收款时间',value:detailValue('paidAt',d.paidAt??t.createdAt)});
  const extraItems=Object.entries(extra)
    .filter(([key,value])=>!used.has(key)&&!(d.manualPricing&&key==='standardAmountCents')&&key!=='spaceNo'&&!!EXTRA_LABEL[key]&&value!==null&&value!==undefined&&value!==''&&(typeof value!=='object'||key==='cards'))
    .map(([key,value])=>({key,label:EXTRA_LABEL[key],value:detailValue(key,value)}));
  return {items,extra:extraItems};
}
const stepLabel=(status?:string|null)=>({pending:'等待执行',waiting:'等待执行回执',done:'步骤已完成',manual:'需人工核查',failed:'执行失败',dry_run:'演练未写入'} as Record<string,string>)[status||'']||'未记录分步结果';
const operationLabel=(action?:string|null)=>({check:'车牌查重',register:'新增车辆登记',renew:'调整停车有效期',restore:'回退停车有效期'} as Record<string,string>)[action||'']||'停车业务办理';
const zeroCard=(t:Txn)=>t.serviceType==='access_card'&&t.amountCents===0&&t.status==='paid';
const txnSyncLabel=(t:Txn)=>t.detail?.parking?.some(p=>p.state==='payment_review')?
 (t.detail.parking.some(p=>p.failureStage==='download')?'设备下发待核对':t.detail.parking.some(p=>p.failureStage==='renewal')?'停车续期待核对':'办理待核对'):
 t.detail?.parking?.some(p=>p.state==='paid')&&t.externalSyncStatus==='synced'?'已销账 · 停车处理中':
 t.serviceType==='access_card'&&t.detail?.cardIssue?.error?'发卡任务未建立':
 t.serviceType==='access_card'&&t.detail?.cardIssue?.batchId?'发卡进度见详情':
 t.serviceType==='parking_monthly'?(t.detail?.execution?.manualDone?'人工登记办结':t.externalSyncStatus==='synced'?(t.detail?.parkingMisStatus==='synced'?'停车已续期 · MIS 已销账':t.detail?.parkingMisStatus==='pending'?'停车已续期 · MIS 待核对':'停车已续期 · 未关联 MIS 销账'):syncLabel(t.externalSyncStatus)):syncLabel(t.externalSyncStatus);
function reversalSyncLabel(t:Txn) {
 if(!t.reversal?.reviewValidity)return '仅冲销金额';
 if(t.externalSyncStatus==='synced')return '有效期已核对';
 if(['queued','running','retry'].includes(t.externalSyncStatus))return '有效期待回退核对';
 return '有效期需人工核对';
}
function renderParkingOperations(t:Txn){
 if(t.serviceType!=='parking_monthly'||(t.reversal&&!t.reversal.reviewValidity))return null;
 const d=t.detail||{},extra=d.extra||{},execution=d.execution;
 const legacy=Array.isArray(extra.parkingSystems)?extra.parkingSystems.filter(s=>s&&typeof s==='object').map((s:any)=>({systemLabel:typeof s.label==='string'?s.label:s.database==='parking1'?'一期停车系统':s.database==='parking2'?'二期停车系统':'停车系统（名称未记录）',previousEndDate:s.previousEndDate,targetEndDate:d.periodTo,status:'unrecorded',action:extra.newVehicle?'register':'renew'})):[];
 const operations:ParkingOperationDetail[]=Array.isArray(d.parkingOperations)&&d.parkingOperations.length?d.parkingOperations:legacy;
 const measured=typeof extra.periodEnd==='string'?extra.periodEnd.slice(0,10):null;
 const mismatch=!t.reversal&&measured&&d.periodTo&&measured!==d.periodTo.slice(0,10);
 return <section className="rec-detail-extra" aria-label="车辆系统操作">
  <div className="rec-operation-heading"><b>车辆系统操作</b><span className="tag mute">{t.reversal?reversalSyncLabel(t):txnSyncLabel(t)}</span></div>
  {mismatch?<p className="rec-operation-warning" role="note">日期不一致：办理目标到期日 {d.periodTo}，计价测算到期日 {measured}。请核对原办理单及系统记录，不要据此重复收款或重办。</p>:null}
  <div className="rec-operation-list">{operations.map((op,i)=><article className="rec-operation" key={`${op.key||'system'}:${i}`}>
   <div className="rec-operation-heading"><b>{blank(op.systemLabel)}{(op.showSpace||op.spaceNo)&&<span> · 车位号 {op.spaceNo||'当时未记录'}</span>}</b> {resultTag(op.status==='unrecorded'?'quiet':stateTone(op.status),stepLabel(op.status))}</div>
   <div className="rec-detail-grid">
    <div className="rec-detail-item"><span>办理动作</span><b>{operationLabel(op.action)}</b></div>
    {op.operationId?<div className="rec-detail-item"><span>关联任务</span><b>#{op.operationId}</b></div>:null}
    {op.operationId&&d.tasks?.find(task=>task.taskId===op.operationId)?.completedAt&&<div className="rec-detail-item"><span>任务结束</span><b>{formatBeijingDateTime(d.tasks.find(task=>task.taskId===op.operationId)!.completedAt!,'YYYY-MM-DD HH:mm:ss')}</b></div>}
    {op.plannedPreviousEndDate?<div className="rec-detail-item"><span>执行计划原到期日</span><b>{op.plannedPreviousEndDate}</b></div>:null}
    {op.plannedTargetEndDate?<div className="rec-detail-item"><span>执行计划目标到期日</span><b>{op.plannedTargetEndDate}</b></div>:null}
    {op.action!=='check'?<><div className="rec-detail-item"><span>{op.action==='restore'?'回退前应为':'原到期日（收款快照）'}</span><b>{op.action==='register'&&!op.previousEndDate?'新办，无原到期日':op.previousEndDate||'当时未记录'}</b></div><div className="rec-detail-item"><span>{op.action==='restore'?'回退目标到期日':'办理目标到期日'}</span><b>{blank(op.targetEndDate)}</b></div></>:null}
   </div>
   <p className="rec-operation-note">执行记录说明：{op.note||'本单未保存该系统的分步执行说明，不能据总状态推定已写入或回读。'}</p>
  </article>)}</div>
  {!operations.length?<p className="muted">本单未保存停车系统名称或分步结果，请核对原办理单与停车系统记录。</p>:null}
  {execution?.operationId?<p className="rec-operation-note">本单关联任务：#{execution.operationId}（不代表完整操作历史）</p>:null}
  {execution?.finishedAt?<p className="rec-operation-note">本轮处理结束：{detailValue('paidAt',execution.finishedAt)}（不等于执行成功）</p>:null}
  {execution?.lastError?<p className="rec-operation-warning">未完成原因：{execution.lastError}</p>:null}
  {execution?.manualDone?<p className="rec-operation-note">人工登记办结：{execution.manualDone.note} {execution.manualDone.at?`（${detailValue('paidAt',execution.manualDone.at)}）`:''}；此为人工登记，不作为自动回读或设备确认凭据。</p>:null}
  <p className="rec-operation-note">以上为本办理单保存的系统执行记录，不是该车全部操作历史。步骤完成不等于设备已生效；现场通行：未验证。</p>
 </section>;
}
type Tone='good'|'bad'|'wait'|'quiet'|'running';
type Point={at?:string|null;label:string;result:string;tone:Tone;note?:React.ReactNode;step?:string;status?:string};
const stateTone=(value?:string|null):Tone=>{
 if(['succeeded','synced','completed','done','issued'].includes(value||''))return 'good';
 if(/^(failed|mis_failed|rejected|not_accepted)$/.test(value||''))return 'bad';
 if(/^(running|started|mis_running|mis_checking|processing)$/.test(value||''))return 'running';
 return value && !['cancelled','observed','mocked','dry_run'].includes(value)?'wait':'quiet';
};
const timeKey=(at?:string|null)=>at && Number.isFinite(Date.parse(at))?Date.parse(at):-Infinity;
function resultTag(tone:Tone,text:string){
 return <span className={'desk-state '+tone}><Icon size={15} name={tone==='good'?'ok-fill':tone==='bad'?'warn-fill':tone==='running'?'sync':tone==='wait'?'clock':'file'}/>{text}</span>;
}
const projectTitle=(t:Txn)=>t.detail?.mis?.project||LABEL[t.serviceType]||'其他业务';
const dbName=(db?:string)=>db==='parking2'?'二期停车库':db==='parking1'?'一期停车库':'停车系统';
// 一个原单可能有多次设备下发。保留全部失败回执，当前状态以本单和未结束任务为准。
function fieldSummary(t:Txn){
 const tasks=t.detail?.tasks||[];
 if(!tasks.length)return '';
 if(tasks.some(task=>!['completed','failed','cancelled'].includes(task.status)))return '现场任务待核对';
 if(tasks.some(task=>task.status==='failed')){
  if(t.detail?.execution?.manualDone)return '有历史失败 · 人工办结';
  return t.externalSyncStatus==='synced'?'有历史失败 · 查看回执':'现场任务失败';
 }
 if(tasks.some(task=>task.status==='cancelled'))return '含已取消任务';
 return '';
}
function receiptSteps(t:Txn){
 const d=t.detail,steps:Step[]=[];
 if(d?.mis)steps.push(...paymentSteps({id:t.id,status:t.status,externalSyncStatus:t.externalSyncStatus,createdAt:t.createdAt,
  execution:{finishedAt:d.mis.finishedAt||d.mis.writeFinishedAt,lastError:d.mis.error},parking:d.parking}));
 if(t.serviceType==='parking_monthly'&&!t.reversal&&!t.operation){
  const ex=d?.execution,ok=t.externalSyncStatus==='synced'&&!ex?.manualDone&&!!ex?.finishedAt;
  const waiting=['running','queued','retry'].includes(t.externalSyncStatus);
  steps.push({label:ok?'停车系统续期已完成':waiting?'等待停车系统续期回执':txnSyncLabel(t),state:ok?'done':waiting?'waiting':'attention',at:ex?.manualDone?.at||ex?.finishedAt});
 }
 if(t.invoiceState||t.invoiceSubmitAt){
  const issued=t.invoiceState==='issued'&&!!t.invoiceNumber;
  const waiting=!issued&&t.invoiceOutcome!=='not_accepted'&&t.invoiceState!=='review'&&!!t.invoiceSubmitAt&&Date.now()-Date.parse(t.invoiceSubmitAt)<180000;
  steps.push({label:issued?'开票成功':t.invoiceOutcome==='not_accepted'?'百旺未受理':waiting?'等待百旺开票回执':'开票结果待核对',state:issued?'done':waiting?'waiting':'attention',at:issued?t.invoiceVerifiedAt:t.invoiceResultAt});
 }
 for(const job of d?.prints||[]){
  const sent=job.state==='sent'&&!!job.receivedAt&&!!job.job;
  const waiting=job.state==='sending'&&Date.now()-Date.parse(job.requestedAt)<60000;
  steps.push({label:sent?'发票打印已发送':waiting?'等待打印队列回执':'打印结果待核对',state:sent?'done':waiting?'waiting':'attention',
   at:job.receivedAt,note:(job.kind==='reprint'?'补打':'首次打印')+(job.job?' · Windows 作业号 '+job.job:'')});
 }
 return steps.sort((a,b)=>timeKey(b.at||undefined)-timeKey(a.at||undefined));
}
function recordEvents(t:Txn){
 const events:Point[]=[];
 const add=(at:Point['at'],label:string,result:string,tone:Tone,note?:React.ReactNode)=>{
  if(at)events.push({at,label,result,tone,note});
 };
 if(!t.standaloneCard&&!t.operation){
  add(t.createdAt,t.reversal?'PMS 登记红冲':zeroCard(t)?'PMS 登记零元发卡':t.status==='paid'?'PMS 登记收款':'PMS 建立办理单','已登记','quiet');
 }
 const mis=t.detail?.mis;
 if(mis){
  const label=projectTitle(t)+' MIS 销账';
  add(mis.writeStartedAt,label+'开始写入','已发起','quiet');
  add(mis.writeFinishedAt,label+'结果',syncLabel(mis.writeStatus||''),stateTone(mis.writeStatus));
  if(mis.action==='inspect'||!mis.writeStartedAt){
   add(mis.startedAt,mis.action==='inspect'?'MIS 开始回查原凭证':'MIS 开始处理','已发起','quiet');
   add(mis.finishedAt,mis.action==='inspect'?'MIS 原凭证核验':'MIS 处理结果',syncLabel(t.externalSyncStatus),stateTone(t.externalSyncStatus));
  }
 }
 add(t.invoicePreviewFailedAt,'开票预览','准备失败','bad');
 add(t.invoicePreviewAt,'开票预览','已生成','quiet');
 add(t.invoiceSubmitAt,'发起百旺开票调用','已提交','quiet');
 add(t.invoiceResultAt,'百旺受理结果',t.invoiceOutcome==='accepted'?'已受理':t.invoiceOutcome==='not_accepted'?'未受理':'待核对',t.invoiceOutcome==='accepted'?'quiet':stateTone(t.invoiceOutcome||'unknown'));
 if(t.invoiceState==='issued')add(t.invoiceVerifiedAt,'百旺开票记录',t.invoiceNumber?'已开票':'票号待核对',t.invoiceNumber?'good':'wait','开票记录更新时间');
 for(const job of t.detail?.prints||[]){
  add(job.requestedAt,job.kind==='reprint'?'发票补打':'发票打印','请求送印','quiet');
  if(job.state==='sent'&&job.job)add(job.receivedAt,'打印队列回执','发票打印已发送','good','Windows 作业号 '+job.job);
 }
 for(const p of t.detail?.parking||[]){
   if(p.renewedAt)add(p.renewedAt,'停车系统 · '+p.plate,'续期已核实','good',p.endDate);
   add(p.receivedAt,'停车系统 · '+p.plate,p.state==='synced'?'设备下发已确认':p.failureStage==='download'?'设备下发待核对':p.failureStage==='mis'?'原凭证待核对':'续期待核对',p.state==='synced'?'good':'bad',p.error);
 }
 const ex=t.detail?.execution;
 if(ex?.manualDone)add(ex.manualDone.at,'人工登记办结','已登记','quiet',ex.manualDone.note);
 if(ex?.finishedAt)add(ex.finishedAt,'停车系统本轮处理',ex.manualDone?'人工登记办结':txnSyncLabel(t),ex.manualDone||ex.status==='synced'?'quiet':stateTone(ex.status),ex.lastError);
 for(const op of t.operation?[t.operation]:t.detail?.tasks||[]){
  const label=dbName(op.database)+' · '+(actions[op.kind]||'车辆操作');
  const proof=[op.taskId?'任务 #'+op.taskId:'',op.deviceVerification==='confirmed'?'设备已确认':op.kind==='download_vehicle'?'暂无设备确认回执':'',op.retryChannels?.length?'补发机号 '+op.retryChannels.join('、'):''].filter(Boolean);
  const requested=op.requestedAt||(!op.historyId&&t.operation?t.createdAt:undefined);
  if(requested&&op.completedAt)add(requested,label,'已发起','quiet',proof[0]);
  events.push({at:op.completedAt||requested||(op.historyId?t.createdAt:null),label,
    result:taskStates[op.status]||'待核对',tone:stateTone(op.status),
    note:[op.completedAt?'结束时间':op.historyId?(op.timeBasis==='detected'?'发现时间':op.timeBasis==='operation'?'实际办理时间':'记录时间'):requested?'发起时间':'未记录时间',...proof].filter(Boolean).join(' · ')});
 }
 const issue=t.detail?.cardIssue;
 for(const e of issue?.events||[]){
  const partial=e.buildings?.some(b=>b.status==='controller_failed');
  const mixed=partial&&e.buildings?.some(b=>b.status==='controller_uploaded');
  events.push({at:e.at,step:e.step,status:e.status,label:CARD_STEP_CN[e.step]||'门禁操作',
   result:mixed?'部分失败':partial?'下发失败':CARD_STEP_STATUS_CN[e.status]||'待核对',
   tone:partial?'bad':stateTone(e.status),
   note:<>{e.sequence?'第 '+e.sequence+' 张 · ':''}{e.message}
    {e.step==='legacy_sync'&&e.status==='failed'&&<span> · 请核对捷顺卡号和房号，再从原单继续登记。</span>}
    {partial&&<span> · {e.message?.includes('离线')?'请现场检查主板，系统每小时自动重试。':'请核对失败楼栋的控制板，在原单重试下发。'}</span>}
    {(e.step==='card_write'||e.step==='card_review')&&<span className="desk-station"><Icon name="laptop" size={15}/>执行电脑（工作站登记名） {e.station||'当时未记录'}</span>}
    {!!e.buildings?.length&&<span className="desk-doors">{e.buildings.map((b,i)=><span key={i} className={b.status==='controller_failed'||b.status==='access_db_failed'?'bad':b.status==='controller_uploaded'?'good':''}>楼栋 {b.name} · {b.status==='controller_uploaded'?'权限下发成功':b.status==='controller_failed'?'权限下发失败':b.status==='access_db_failed'?'二期门禁库写入未确认':b.status==='access_db_written'?'二期门禁库写入成功':'回执结果待核对'}{b.databaseWritten&&b.status!=='access_db_written'?' · 已确认写入二期门禁库':''}</span>)}</span>}
    {e.step==='access_grant'&&!e.buildings?.length&&<span> · 无逐楼下发回执</span>}
   </>});
 }
 return events.sort((a,b)=>timeKey(b.at)-timeKey(a.at));
}
function taskHistory(t:Txn){
 const points=recordEvents(t);
 return <ol className="desk-history" data-testid={t.detail?.cardIssue?'record-card-timeline':undefined}>
  {points.map((p,i)=><li key={i} data-step={p.step} data-status={p.status} className={'desk-event '+p.tone}>
   <time dateTime={p.at||undefined}>{Number.isFinite(timeKey(p.at))?formatBeijingDateTime(p.at!,'YYYY-MM-DD HH:mm:ss'):'时间未记录'}</time>
   <b>{p.label}</b>{resultTag(p.tone,p.result)}
   {p.note&&<div className="desk-event-note">{p.note}</div>}
  </li>)}
 </ol>;
}
/** PMS收款事实与源库执行状态分开；统计来自完整服务端筛选，不累计本页。 */
export default function Records(){
 const nav=useNavigate(),session=useSession();
 const [params]=useSearchParams();
 const initialQuery=(params.get('q')??'').trim().slice(0,120);
 const [filter,setFilter]=useState<Filter>(''),[draft,setDraft]=useState(initialQuery),[term,setTerm]=useState(initialQuery),[page,setPage]=useState(1),[pageSize,setPageSize]=useState(10),[from,setFrom]=useState(''),[to,setTo]=useState(''),[revision,setRevision]=useState(0);
 const [refresh,setRefresh]=useState(0);
 const [result,setResult]=useState<{key:string;data:Ledger}|null>(null),[failure,setFailure]=useState<{key:string;message:string}|null>(null),[loading,setLoading]=useState(false);
 const [issuedOnly,setIssuedOnly]=useState(params.get('invoice')==='issued');
 const [resume,setResume]=useState<{id:number;scope:string;confirm?:boolean}|null>(null);
 const [invoice,setInvoice]=useState<{row:Txn;scope:string}|null>(null);
 const [expanded,setExpanded]=useState<number[]>([]);
 const [reverseTarget,setReverseTarget]=useState<Txn|null>(null);
 const [checking,setChecking]=useState<number|null>(null),[checkNotice,setCheckNotice]=useState('');
 const [reverseNotice,setReverseNotice]=useState('');
 const canEditFees=!!(session.access?.isPlatformAdmin||session.access?.isTenantAdmin||session.access?.pages?.fees?.edit);
 const key=JSON.stringify([session.generation,session.user?.id,session.actingTenant?.id,session.access?.scopeAll,session.access?.communityIds,filter,issuedOnly,term,page,pageSize,from,to,revision]);
 const generation=useRef({key,n:0});if(generation.current.key!==key)generation.current={key,n:generation.current.n+1};
 // 只读刷新保留正在核对的详情。查询和权限范围变化仍清空。
 useEffect(()=>{setExpanded([]);setCheckNotice('')},[key]);
 useEffect(()=>{
  const n=++generation.current.n;let alive=true;const valid=()=>alive&&generation.current.key===key&&generation.current.n===n;
  setLoading(true);setFailure(null);
  request<Ledger>({url:'/business/transaction-ledger',query:{includeOperations:1,invoice:issuedOnly?'issued':'all',page,pageSize,q:term||undefined,from:from||undefined,to:to||undefined,...(filter==='free'?{kind:'free'}:filter==='refunded'?{status:'refunded'}:filter?{serviceType:filter}:{})}})
   .then(data=>{if(!valid())return;if(!Array.isArray(data.rows)||!Number.isSafeInteger(data.total)||!Number.isSafeInteger(data.summary?.netCents))throw Error('bad contract');setResult({key,data});if(data.page!==page)setPage(data.page);})
   .catch(()=>{if(valid()){setResult(null);setFailure({key,message:'办理记录读取失败，条件已保留，请重试'});}})
   .finally(()=>{if(valid())setLoading(false)});
  return()=>{alive=false};
 },[key,refresh]);
 const data=result?.key===key?result.data:null,error=failure?.key===key?failure.message:'';
 useEffect(()=>{
  if(loading||!data||!data.rows.some(t=>expanded.includes(t.id)&&receiptSteps(t).some(s=>s.state==='waiting')))return;
  const timer=setTimeout(()=>setRefresh(v=>v+1),5000);
  return()=>clearTimeout(timer);
 },[expanded,data,loading]);
 const submit=()=>{setTerm(draft.trim());setPage(1);setRevision(v=>v+1)};
 const toggle=(id:number)=>setExpanded((prev)=>prev.includes(id)?prev.filter((value)=>value!==id):[...prev,id]);
 const filters:Array<[Filter,string]>=[['','全部'],['parking_monthly','停车'],['access_card','门禁卡'],['mis_property','物业费'],['mis_berth','泊位费'],['free','免费'],['refunded','红冲 / 退款']];
 async function checkInvoice(t:Txn){
  if(checking!==null)return;
  setChecking(t.id);setCheckNotice('');
  const previousKey=generation.current.key;
  try{
   const order=await request<{state:string;outcome?:string;reason?:string}>({method:'POST',url:'/fees/baiwang/cashier/'+t.id+'/reconcile'});
   if(generation.current.key!==previousKey)return;
   if(order.state==='issued'){setRefresh(n=>n+1)}else if(order.outcome==='not_accepted')setCheckNotice(rejectionText(order));else setCheckNotice('百旺尚未确认开票结果，请稍后回查。');
  }catch(e){if(generation.current.key===previousKey)setCheckNotice(e instanceof Error?e.message:'回查失败，请稍后重试')}
  finally{setChecking(null)}
 }
 const renderDetail=(t:Txn,field=fieldSummary(t))=>{
  if(t.operation){
   const op=t.operation,before=op.before;
   const facts:Array<[string,unknown]>=[
    ['停车系统',op.database==='parking2'?'二期停车库':op.database==='parking1'?'一期停车库':op.database],
    ['时间依据',op.historyId?(op.timeBasis==='detected'?'旧库变化发现时间':op.timeBasis==='operation'?'实际办理时间':'当时未记录'):null],['操作人',t.cashier],['完成时间',op.completedAt&&formatBeijingDateTime(op.completedAt,'YYYY-MM-DD HH:mm:ss')],
    ['新车牌',op.newPlate!==op.plate?op.newPlate:null],['退款申请额',op.refund],['退押金申请额',op.depositRefund],
    ['注销回读',op.kind==='delete_vehicle'&&op.verified===true&&op.remaining===0?'已核实，旧库剩余 0 条':null],
    ['设备回执',op.deviceVerification==='confirmed'?'已确认':null],['已补发机号',op.retryChannels?.join('、')],
    ['本次授权',op.garages?.map(g=>garages[g]||g).join('、')],['本次车位',Object.entries(op.garageNumbers||{}).map(([g,n])=>(garages[g]||g)+' '+n+'号').join('、')],
   ];
   if(op.kind==='delete_vehicle'){
    if(before)facts.push(['注销前授权',before.garages?.map(g=>garages[g]||g).join('、')||'无已记录授权'],['注销前车位',before.spaceNo||'未记录'],['原有效期起',before.startDate||'未记录'],['原到期日',before.endDate||'未记录']);
    else facts.push(['注销前车库、车位及有效期','当时未记录']);
   }
   return <div className="rec-detail"><section className="desk-progress"><div className="desk-progress-hd"><Icon name="car"/><b>车辆操作记录</b><small>北京时间 · 最新在前</small></div>{taskHistory(t)}</section><div className="rec-detail-grid">{facts.filter(([,v])=>v!=null&&v!=='').map(([label,v])=><div key={label} className="rec-detail-item"><span>{label}</span><b>{String(v)}</b></div>)}</div></div>;
  }
  const {items,extra}=detailItems(t);
  const review=t.detail?.manualPricing;
  const missing='当时未记录';
  const amount=(cents:number|null)=>cents!=null&&Number.isSafeInteger(Number(cents))?money(Number(cents)/100):missing;
  const auditDate=(value:string|null)=>value?formatBeijingDateTime(value,'YYYY-MM-DD HH:mm'):missing;

  return (
   <div className="rec-detail">
    <section className="desk-progress" aria-label={t.standaloneCard?'独立发卡任务':'收款与开票进度'}>
     <div className="desk-progress-hd"><Icon name="flow" size={19}/><b>后台执行记录</b><small>北京时间 · 最新在前</small>
      <button className="btn sm" type="button" disabled={loading} onClick={()=>setRefresh(n=>n+1)}><Icon name="refresh" size={15}/>{loading?'读取中…':'刷新进度'}</button>
     </div>
     <ReceiptSteps steps={receiptSteps(t)} onRefresh={()=>setRefresh(n=>n+1)}/>
     {t.detail?.mis&&<div className="desk-proof"><Icon name="server"/><b>{projectTitle(t)} MIS 销账</b>
       {resultTag(stateTone(t.externalSyncStatus),syncLabel(t.externalSyncStatus))}
       <span>本次合并收款 {t.detail.mis.bills.length} 笔 · 实收 {money(t.amountCents/100)}</span>
       {t.detail.mis.attempts>0&&<span>已处理 {t.detail.mis.attempts} 次</span>}
       {t.detail.mis.receiptNo&&<span>MIS 凭证 {t.detail.mis.receiptNo}</span>}
       {t.detail.mis.error&&<span className="desk-error">{t.detail.mis.error}</span>}
       {!t.detail.mis.startedAt&&!t.detail.mis.writeStartedAt&&<small>暂无 MIS 执行时间。</small>}
     </div>}
     {(t.invoiceState||t.invoicePreviewAt||t.invoicePreviewFailedAt||t.invoiceSubmitAt)&&<div className="desk-proof"><Icon name="receipt"/><b>百旺发票</b>
      {t.invoiceState==='issued'&&t.invoiceNumber?<>{resultTag('good','已开票')}<span>发票号码 {t.invoiceNumber}</span><button type="button" className="btn sm" onClick={()=>setInvoice({row:t,scope:key})}>查看原票及补打</button> <InvoicePickup id={t.id} number={t.invoiceNumber}/></>:<>
       {t.invoiceOutcome==='confirmation'?resultTag('wait','等待二次确认'):t.invoiceOutcome==='not_accepted'?resultTag('bad','百旺未受理'):t.invoiceState||t.invoiceSubmitAt?resultTag('wait','开票待核对'):timeKey(t.invoicePreviewFailedAt)>timeKey(t.invoicePreviewAt)?resultTag('bad','预览失败'):resultTag('quiet','已生成预览')}
       {t.invoiceOutcome==='not_accepted'&&<small>{rejectionText({reason:t.invoiceReason})}</small>}
       {t.invoiceOutcome==='confirmation'&&(t.serviceType==='access_card'?!!(session.access?.isPlatformAdmin||session.access?.isTenantAdmin||session.access?.pages.business?.edit):canEditFees)&&<button className="btn sm" onClick={()=>setResume({id:t.id,scope:key,confirm:true})}>继续确认开票</button>}
       {t.invoiceState&&t.invoiceOutcome!=='confirmation'&&(t.serviceType==='access_card'?session.access?.pages?.business?.edit||session.access?.isTenantAdmin||session.access?.isPlatformAdmin:canEditFees)&&<button className="btn sm" disabled={checking!==null} onClick={()=>void checkInvoice(t)}>{checking===t.id?'正在回查…':'回查百旺开票结果'}</button>}
      </>}
      {t.invoiceState&&!t.invoiceSubmitAt&&<small>未记录百旺调用时间。</small>}
     </div>}
     {t.serviceType==='access_card'&&<section aria-label="门禁发卡进度" className="desk-proof">
       <Icon name="key"/><b>门禁发卡</b>
       {t.detail?.cardIssue?<>{t.detail.cardIssue.batchId&&<span>任务 #{t.detail.cardIssue.batchId}{t.detail.cardIssue.quantity?' · '+t.detail.cardIssue.quantity+' 张':''}</span>}
        {t.detail.cardIssue.phase==='phase1'&&<span>一期发卡，二期门禁写入及权限下发不适用。</span>}
        {!!t.detail.cardIssue.targets?.length&&<span>本批目标楼栋 · {t.detail.cardIssue.targets.join('、')}</span>}
        {t.detail.cardIssue.batchId&&<button className="btn sm" onClick={()=>nav('/access-cards?batchId='+t.detail!.cardIssue!.batchId)}>查看原单进度与重试</button>}
        {t.detail.cardIssue.error?<span className="desk-error" role="alert">未建立发卡任务：{t.detail.cardIssue.error}</span>:!t.detail.cardIssue.events.length&&<span>发卡任务已建立，等待节点回执。</span>}
       </>:<span>本笔收费未记录关联发卡批次，无法核对写卡电脑、时间或逐楼下发结果。</span>}
     </section>}
     {t.serviceType==='parking_monthly'&&<div className="desk-proof"><Icon name="car"/><b>停车系统</b>
      {resultTag(t.detail?.execution?.manualDone||t.externalSyncStatus==='synced'?'quiet':stateTone(t.externalSyncStatus),t.reversal?reversalSyncLabel(t):txnSyncLabel(t))}
      {!t.detail?.execution?.finishedAt&&!t.detail?.tasks?.length&&<small>暂无后台任务完成时间</small>}</div>}
     {field&&<div className="desk-proof"><Icon name="cpu"/><b>现场任务</b>{resultTag(field.startsWith('有历史失败')?'quiet':'wait',field)}<span>共 {t.detail?.tasks?.length} 条 · 按每次实际回执列示</span></div>}
     {taskHistory(t)}
    </section>
    <div className="rec-detail-head"><Icon name="clipboard" size={18}/><b>业务明细</b><span className="muted">单号 {t.txnNo}</span></div>
    {t.reversedByTxnNo&&<p className="rec-operation-note">红冲单 {t.reversedByTxnNo}</p>}
    {t.reversal&&<p className="rec-operation-note">原单 {t.reversal.originalTxnNo} · 原因 {t.reversal.reason}</p>}
    <div className="rec-detail-grid">
     {items.map((item)=><div className="rec-detail-item" key={item.label}><span>{item.label}</span><b>{item.value}</b></div>)}
    </div>
    {review&&<section className="rec-detail-extra" aria-label="人工核价"><b>人工核价</b>
      <dl className="rec-review-amounts">{[['标准金额',amount(review.standard)],[review.decision==='recorded'?'登记金额':'核定金额',amount(review.approvedAmount)],['实收金额',amount(review.received)]].map(([k,v])=><div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      <div className="rec-detail-grid">{(review.decision==='recorded'?[['调整理由',review.reason],['经办人',t.cashier||review.requestedBy],['登记时间',auditDate(review.requestedAt)]]:[['调整理由',review.reason],['审批结果',({approved:'通过',rejected:'驳回',pending:'待审批'} as Record<string,string>)[review.decision||'']],
        ['申请人',review.requestedBy],['申请时间',auditDate(review.requestedAt)],['审批人',review.decidedBy],['审批时间',auditDate(review.decidedAt)],['审批意见',review.decisionReason]]).map(([k,v])=><div className="rec-detail-item" key={k}><span>{k}</span><b>{v||missing}</b></div>)}</div>
    </section>}
    {renderParkingOperations(t)}
     {extra.length?(
     <div className="rec-detail-extra">
      <div className="rec-detail-sub">计价与补充信息</div>
      <div className="rec-detail-grid">
       {extra.map((item)=><div className="rec-detail-item" key={item.key}><span>{item.label}</span><b>{item.value}</b></div>)}
      </div>
     </div>
    ):null}
   </div>
  );
 };
 return <div className="fee-desk ledger-desk">
  <div className="ph"><div><div className="h1row"><ToneIcon kind="records"/><h1>办理记录</h1></div><p>收款流水、门禁发卡与车辆操作 · 数据范围：{session.access?.scopeAll?'全部管理处':`${session.access?.communityIds?.length||0}个授权小区`}</p></div><button className="btn" onClick={()=>nav('/pending')}><Icon name="clock"/>查看待处理</button><button className="btn" onClick={()=>nav('/fees')}><Icon name="receipt"/>收费流水</button></div>
  <div className="card desk-filters"><div className="chips"><label className="chip"><input type="checkbox" checked={issuedOnly} onChange={e=>{setIssuedOnly(e.target.checked);setPage(1)}}/> 仅看已开票</label>{filters.map(([k,label])=><button className={`chip ${filter===k?'on':''}`} aria-pressed={filter===k} key={k} onClick={()=>{setFilter(k);setPage(1)}}>{k==='parking_monthly'||k==='access_card'||k==='mis_property'||k==='mis_berth'?<CounterGlyph kind={k==='parking_monthly'?'pk':k==='access_card'?'ac':k==='mis_property'?'wy':'bw'}/>:<Icon name={k==='free'?'key':k==='refunded'?'refresh':'apps'} size={16}/>}{label}</button>)}</div>
  <div className="desk-query">
   <input className="in" aria-label="办理记录搜索" placeholder="房号 / 车牌 / 经办人 / 办理单号 / 发票号码" style={{flex:'1 1 260px',minWidth:0}} value={draft} onChange={e=>setDraft(e.target.value)} onKeyDown={e=>{if(e.key==='Enter')submit()}}/>
   <label>办理日期 <DateInput value={from} onChange={e=>{setFrom(e.target.value);setPage(1)}} style={{width:160}}/></label><span>至</span><DateInput aria-label="结束收款日期" value={to} onChange={e=>{setTo(e.target.value);setPage(1)}} style={{width:160}}/>
   <button className="btn p" onClick={submit}><Icon name="search"/>查询</button>
  </div><div className="desk-totals">
   <span><Icon name="receipt"/>办理笔数 <b>{data?data.total:'—'}</b>{data&&<small>免费 {data.summary.freeCount} 笔</small>}</span>
   <span><Icon name="wallet"/>筛选实收 <b>{data?money(data.summary.paidCents/100):'—'}</b></span>
   <span><Icon name="refresh"/>红冲 / 退款 <b>{data?money(data.summary.refundedCents/100):'—'}</b></span>
   <span><Icon name="cash"/>筛选净额 <b data-testid="ledger-net">{data?money(data.summary.netCents/100):'—'}</b></span>
  </div></div>
  <ParkingRequestRows pending={false} />
  {error?<div role="alert" className="note" style={{color:'var(--dang)'}}>{error}<button className="btn" onClick={()=>setRevision(v=>v+1)}>重试</button></div>:null}
  {checkNotice&&<p role="status">{checkNotice}</p>}
  {reverseNotice&&<p role="status" className="note">{reverseNotice}</p>}
  {loading?<div role="status" className="note"><span className="spin"/>正在读取办理记录与完整筛选汇总…</div>:null}
  <div className="card desk-ledger"><div className="t-scroll" style={{overflowX:'auto',maxWidth:'100%'}}><table className="tbl rec-table" style={{minWidth:1000}}><thead><tr><th>业务 / 对象</th><th>实收金额</th><th>收款方式</th><th>办理时间</th><th>经办人</th><th>收款事实 / 发票</th><th>外部核验</th><th style={{width:136}}>操作</th></tr></thead><tbody>
   {data?.rows.map(t=>{
    const open=expanded.includes(t.id),field=fieldSummary(t);
    if(t.standaloneCard){
      const status:Record<string,string>={waiting_for_card:'等待放卡',processing:'办理中',needs_operator:'待处理',completed:'已完成',cancelled:'已取消'};
      return [<tr key={t.id} className={open?"rec-row open":"rec-row"} onClick={()=>toggle(t.id)}>
        <td><CounterGlyph kind="ac"/><b>门禁发卡 {t.address}</b><div className="muted">任务 {t.txnNo}</div></td>
        <td>—</td><td>—</td><td>{formatBeijingDateTime(t.createdAt,'YYYY-MM-DD HH:mm:ss')}</td>
        <td>{blank(t.cashier)}</td><td>独立发卡</td><td>{resultTag(stateTone(t.status),status[t.status]||'待核对')}</td>
        <td><button className="btn sm" aria-expanded={open} onClick={e=>{e.stopPropagation();toggle(t.id)}}><Icon name="chev" size={13} style={{transform:open?'rotate(180deg)':undefined}}/>{open?'收起':'详情'}</button></td>
      </tr>,open?<tr key={t.id+'-detail'} className="rec-detail-row"><td colSpan={8} className="rec-detail-cell">{renderDetail(t,field)}</td></tr>:null];
    }
    if(t.operation){const op=t.operation; return [<tr key={t.id} className={open?"rec-row open":"rec-row"} onClick={()=>toggle(t.id)}>
     <td><CounterGlyph kind="pk"/><b>{actions[op.kind]||'车辆操作'} {t.plateNo}</b><div className="muted">{op.taskId?'任务 #'+op.taskId:'历史 #'+op.historyId}</div></td>
     <td>—</td><td>—</td><td>{formatBeijingDateTime(t.createdAt,'YYYY-MM-DD HH:mm:ss')}</td><td>{blank(t.cashier)}</td><td>车辆操作</td>
     <td>{resultTag(stateTone(op.status),taskStates[op.status]||'未记录')}</td><td><button className="btn sm" aria-expanded={open} onClick={e=>{e.stopPropagation();toggle(t.id)}}><Icon name="chev" size={13} style={{transform:open?'rotate(180deg)':undefined}}/>{open?'收起':'详情'}</button></td></tr>,
     open?<tr key={t.id+'-detail'} className="rec-detail-row"><td colSpan={8} className="rec-detail-cell">{renderDetail(t,field)}</td></tr>:null];}
    return [
     <tr key={t.id} className={`rec-row${open?' open':''}`} onClick={()=>toggle(t.id)}>
      <td><CounterGlyph kind={t.serviceType==='access_card'?'ac':t.serviceType==='mis_property'?'wy':t.serviceType==='mis_berth'?(t.detail?.mis?.project==='车辆管理费'?'garage':'bw'):'pk'}/><b>{t.reversal?'停车红冲':t.detail?.extra?.newVehicle===true?'新办车牌':projectTitle(t)} {t.plateNo||t.address||'—'}</b><div className="muted" style={{fontSize:13}}>单号 {t.txnNo}</div></td>
      <td className="nw"><b className="money">{t.status==='pending_card' || (t.serviceType==='access_card' && t.status==='cancelled')?'—':money(t.amountCents/100)}</b></td>
      <td className="nw">{payText(t.detail?.paymentMethod??t.paymentMethod)}</td>
      <td className="nw">{backdatedCollection(t) ?? formatBeijingDateTime(t.createdAt, 'YYYY-MM-DD HH:mm')}</td>
      <td className="nw">{blank(t.detail?.operatorName??t.cashier)}</td>
      <td className="nw">{t.reversal?'红冲单':t.reversedByTxnNo?'已红冲':t.status==='pending_card'?'待发卡办结':zeroCard(t)?'零元发卡':t.status==='paid'?'已登记收款':t.status==='refunded'?'已退款':t.status==='cancelled'?'已取消':'待核实'}{!t.reversal&&t.status==='paid'&&<div className="muted">{t.invoiceState==='issued'&&t.invoiceNumber?'已开票 · '+t.invoiceNumber:t.invoiceOutcome==='not_accepted'?'百旺未受理':t.invoiceState?'开票待核对':t.invoicePreviewAt?'已预览，未提交':zeroCard(t)?'无需开票':'暂无关联发票'}</div>}</td>
      <td><span className={`tag ${t.detail?.parking?.some(p=>p.state==='payment_review')?'warn':t.externalSyncStatus==='synced'&&!t.detail?.parking?.some(p=>p.state==='paid')&&!t.detail?.execution?.manualDone&&t.serviceType!=='access_card'&&!field?'ok':/unknown|failed|manual/.test(t.externalSyncStatus)?'warn':'mute'}`}>{t.reversal?reversalSyncLabel(t):txnSyncLabel(t)}</span>{field&&<div className="muted">{field}</div>}</td>
      <td className="nw"><div className="rec-actions">
       <button type="button" className="btn sm rec-detail-btn" aria-expanded={open} onClick={(e)=>{e.stopPropagation();toggle(t.id)}}><Icon name="chev" size={13} style={{transform:open?'rotate(180deg)':undefined}}/>{open?'收起':'详情'}</button>
       {canEditFees&&['mis_berth','mis_property'].includes(t.serviceType)&&t.status==='paid'&&t.amountCents>0&&!t.reversal&&!t.reversedByTxnNo&&!t.invoiceState&&!t.invoiceSubmitAt&&
         <button type="button" className="btn sm" onClick={e=>{e.stopPropagation();setResume({id:t.id,scope:key})}}>继续开票</button>}
       {t.invoiceState==='issued'&&t.invoiceNumber&&<button type="button" className="btn sm" onClick={e=>{e.stopPropagation();setInvoice({row:t,scope:key})}}>查看发票</button>}
       {t.invoiceState==='issued'&&t.invoiceNumber&&<InvoicePickup id={t.id} number={t.invoiceNumber}/>}
       {canEditFees&&t.canReverse&&<button type="button" className="btn sm rec-reverse-btn" onClick={e=>{e.stopPropagation();setReverseNotice('');setReverseTarget(t);}}>红冲</button>}
      </div></td>
     </tr>,
     open?<tr key={`${t.id}-detail`} className="rec-detail-row"><td colSpan={8} className="rec-detail-cell">{renderDetail(t,field)}</td></tr>:null,
    ];
   })}
   {data&&!data.rows.length?<tr><td colSpan={8} className="muted" style={{padding:28,textAlign:'center'}}>没有匹配的办理记录</td></tr>:null}
  </tbody></table></div></div>
  <div className="desk-pager"><label>每页 <select className="in" value={pageSize} onChange={e=>{setPageSize(Number(e.target.value));setPage(1)}}>{[10,50,100].map(n=><option key={n} value={n}>{n}条</option>)}</select></label><span>{data?`第${data.page}页 / 共${Math.max(1,Math.ceil(data.total/pageSize))}页`:'页数未获取'}</span><button className="btn" disabled={loading||!data||page<=1} onClick={()=>setPage(p=>p-1)}>上一页</button><button className="btn" disabled={loading||!data||page*pageSize>=data.total} onClick={()=>setPage(p=>p+1)}>下一页</button></div>
  <p className="muted">收款已登记不代表MIS/停车/门禁已完成。结果未知时先核对原办理单，不要重新收款。</p>
  {resume?.scope===key&&<CashierInvoice resume={resume.confirm} key={resume.id} id={resume.id}
    scope={JSON.stringify([session.actingTenant?.id??session.user?.tenantId,session.user?.id,session.actingOffice?.id])}
    onClose={()=>{setResume(null);setRefresh(n=>n+1)}}/>}
  {invoice?.scope===key&&invoice.row.invoiceNumber&&<RecordInvoice key={invoice.row.id} id={invoice.row.id} txnNo={invoice.row.txnNo} number={invoice.row.invoiceNumber} tenant={session.actingTenant?.id??session.user?.tenantId??0} canPrint={!!(session.access?.pages?.business?.edit||(invoice.row.serviceType!=='access_card'&&canEditFees)||session.access?.isPlatformAdmin||session.access?.isTenantAdmin)} onClose={()=>{setInvoice(null);setRefresh(n=>n+1)}}/>}
  {reverseTarget&&canEditFees&&<ParkingReversalSheet key={reverseTarget.id} payment={reverseTarget} onClose={()=>setReverseTarget(null)} onReversed={result=>{
   setReverseNotice(`已红冲 ${money(result.amountCents/100)} · 红冲单 ${result.reversalTxnNo}`);
   setReverseTarget(null);setRevision(value=>value+1);
  }}/>}
 </div>;
}
