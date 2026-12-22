import {ConflictException} from '@nestjs/common';
import {EntityManager,In} from 'typeorm';
import {AccessCardIssueBatch,AccessCardIssueEvent,AccessCardIssueItem,AccessCardLegacyCardCheck} from '../../entities';
import {BusinessLog,BusinessTransaction} from '../../entities';
import {BusinessTransactionStatus as Payment} from '../../common/enums';
import {uncertainCardWrites} from './card-write-rejection';

export const continuation='已识别未办完的原卡，按本次房号只读复核';
export const scanRef='CARD_SCAN';
type Scope={tenantId:number;batchId:number;itemId:number;attempt:number};
export async function requestCardReview(manager:EntityManager,scope:Scope,operator:
  {userId:number}|{expectedUid:string;expectedNumber:number;expectedBuilding:string;reason:string}) {
  const {tenantId,batchId,itemId,attempt}=scope;
  const batch=await manager.getRepository(AccessCardIssueBatch).findOne({where:{tenantId,id:batchId},lock:{mode:'pessimistic_write'}});
  const repo=manager.getRepository(AccessCardIssueItem);
  const item=await repo.findOne({where:{tenantId,batchId,id:itemId},lock:{mode:'pessimistic_write'}});
  if(!batch||!item||!batch.workstationId||batch.workstationId.startsWith('local-')||
     item.cardStatus!=='waiting_for_card'||item.cardCompletedAt||item.icCardNo||item.legacySyncStatus!=='pending'||
     item.legacySyncedAt||item.accessCompletedAt||['cancelled','completed'].includes(batch.status))
    throw new ConflictException('原单已变化，请刷新后核对');
  if(item.lastErrorRef===scanRef)return;
  if(attempt!==item.attempts||item.leaseAgentKey)throw new ConflictException('本轮已结束或工作站仍在处理，请刷新原单');
  const events=manager.getRepository(AccessCardIssueEvent);
  const failure=await events.findOne({where:[{tenantId,batchId,itemId,step:'card_write',message:In(uncertainCardWrites)},{tenantId,batchId,itemId,step:'card_resume',message:continuation}],order:{id:'DESC'}});
  const check=await manager.getRepository(AccessCardLegacyCardCheck).findOneBy({tenantId,itemId});
  if(!failure||!check||check.status!=='clear'||!check.allocatedIcNo||!check.checkedAt||check.checkedAt>failure.createdAt)
    throw new ConflictException('缺少原卡查重、分号或写后回读证据，禁止续办');
  const actor='userId' in operator?operator.userId:null;
  if('expectedUid' in operator){
    if(check.icCardNo!==operator.expectedUid||check.allocatedIcNo!==operator.expectedNumber||batch.targetBuildingIds.length!==1||
       !operator.reason.trim()||!(await manager.query('SELECT 1 FROM buildings WHERE tenant_id=$1 AND id=$2 AND building_no=$3',
          [tenantId,batch.targetBuildingIds[0],operator.expectedBuilding])).length)
      throw new ConflictException('卡号、分配号或目标楼栋与指定原单不符');
  }
  item.lastErrorRef=scanRef;
  item.lastErrorMessage='等待原工作站只读核对已授权卡';
  item.updatedBy=actor;
  await repo.save(item);
  batch.status='needs_operator';
  await manager.getRepository(AccessCardIssueBatch).save(batch);
  await events.save(events.create({tenantId,batchId,itemId,step:'card_review',status:'started',
    message:'已请求核对原卡，不写卡、不收款',detail:{sequence:item.sequence,attempt,sourceEvent:failure.id,
    ...(actor?{operatorId:actor}:{source:'production-maintenance',reason:'reason' in operator?operator.reason:''})},createdBy:actor,updatedBy:actor}));
}

// 只处理收银台在建批次的关联流水。保留原金额、经办人及办理记录，重复回执不重复入账。
export async function settleCardSale(manager:EntityManager,batch:AccessCardIssueBatch,completed:boolean) {
  if(!batch.idempotencyKey?.startsWith('sale-'))return;
  const repo=manager.getRepository(BusinessTransaction);
  const payment=await repo.findOne({where:{tenantId:batch.tenantId,txnNo:batch.idempotencyKey.slice(5),
    targetType:'access_card_batch',targetId:batch.id},lock:{mode:'pessimistic_write'}});
  if(!payment||payment.serviceType!=='access_card')throw new ConflictException('发卡流水与当前批次不符');
  if(payment.status!==Payment.PENDING_CARD){
    if(completed || payment.status===Payment.CANCELLED)return;
    if(payment.status!==Payment.PAID || payment.amountCents!==0)
      return false;
  }
  payment.status=completed?Payment.PAID:Payment.CANCELLED;
  await repo.save(payment);
  const logs=manager.getRepository(BusinessLog);
  await logs.save(logs.create({tenantId:batch.tenantId,transactionId:payment.id,
    action:completed?'payment_confirmed':'card_payment_cancelled',
    detail:{batchId:batch.id,amountCents:payment.amountCents,paymentMethod:payment.paymentMethod},
    createdBy:null,updatedBy:null}));
}

// 原卡只允许移交尚未登记的写后回读证据。当前任务的地址、楼栋和工作站均取自本次办理。
export async function continueAtCounter(manager:EntityManager,current:AccessCardIssueItem,uid:string,station:string){
  const tenantId=current.tenantId;
  return manager.transaction(async em=>{
    const [prior]=await em.query(`SELECT i.id,i.batch_id,e.id AS evidence FROM access_card_legacy_card_checks c
      JOIN access_card_issue_items i ON i.id=c.item_id AND i.tenant_id=c.tenant_id
      JOIN access_card_issue_events e ON e.item_id=i.id AND e.tenant_id=i.tenant_id AND e.batch_id=i.batch_id
      WHERE c.tenant_id=$1 AND c.ic_card_no=$2 AND i.id<>$3 AND i.card_completed_at IS NULL
      AND c.checked_at<=e.created_at AND ((e.step='card_write' AND e.message=ANY($4::text[]))
        OR (e.step='card_resume' AND e.message=$5)) ORDER BY e.id DESC LIMIT 1`,
      [tenantId,uid,current.id,uncertainCardWrites,continuation]);
    if(!prior)return null;
    const blocked='原卡正在处理或已有登记，请保持卡片放稳，核对当前办理进度。';
    if(prior.batch_id===current.batchId)return blocked;
    const batches=em.getRepository(AccessCardIssueBatch),items=em.getRepository(AccessCardIssueItem);
    const pair=await batches.find({where:{tenantId,id:In([prior.batch_id,current.batchId])},order:{id:'ASC'},lock:{mode:'pessimistic_write'}});
    const old=pair.find(b=>b.id===prior.batch_id),next=pair.find(b=>b.id===current.batchId);
    if(!old||!next||old.id>=next.id||old.communityId!==next.communityId||old.quantity!==1||
       old.completedAt||['completed','cancelled'].includes(old.status)||next.workstationId!==station||
       !['processing','waiting_for_card'].includes(next.status))return blocked;
    const source=await items.findOne({where:{tenantId,id:prior.id,batchId:old.id},lock:{mode:'pessimistic_write'}});
    const target=await items.findOne({where:{tenantId,id:current.id,batchId:next.id},lock:{mode:'pessimistic_write'}});
    const clean=(i:AccessCardIssueItem)=>i.cardStatus==='waiting_for_card'&&!i.icCardNo&&!i.cardCompletedAt&&
      i.legacySyncStatus==='pending'&&!i.legacySyncedAt&&!i.legacyPersonNo&&!i.legacyHouseSequence&&!i.accessCompletedAt&&!i.controllerResults?.length;
    if(!target||target.leaseAgentKey!==station||target.attempts!==current.attempts||!target.leaseExpiresAt||
       target.leaseExpiresAt<=new Date()||!clean(target))throw new ConflictException('当前发卡状态已变化，请刷新进度');
    if(!source||source.leaseAgentKey||source.lastErrorRef===scanRef||!clean(source))return blocked;
    const checks=em.getRepository(AccessCardLegacyCardCheck);
    const check=await checks.findOne({where:{tenantId,itemId:source.id},lock:{mode:'pessimistic_write'}});
    if(!check||check.icCardNo!==uid||check.status!=='clear'||!check.checkedAt||!check.allocatedIcNo||
       check.matches.length||check.leaseAgentKey||await checks.findOneBy({tenantId,itemId:target.id}))return blocked;
    // 旧版已收实款不能自动冲销。新流程的待办款只在整单交付后入账。
    if(await settleCardSale(em,old,false)===false)return '原卡已有历史实收，请核对收款记录，勿重复收款。';
    old.status='cancelled';next.status='needs_operator';
    await batches.save([old,next]);
    check.itemId=target.id;
    await checks.save(check);
    target.lastErrorRef=scanRef;target.lastErrorMessage=continuation;
    target.leaseAgentKey=null;target.leaseExpiresAt=null;
    await items.save(target);
    const events=em.getRepository(AccessCardIssueEvent);
    const detail={previousBatchId:old.id,currentBatchId:next.id,sourceEvent:prior.evidence,icCardNo:uid};
    await events.save([events.create({tenantId,batchId:old.id,itemId:source.id,step:'card_resume',status:'succeeded',
      message:'已停止本次办理，原卡由新任务继续，不重复写卡或收费',detail}),
      events.create({tenantId,batchId:next.id,itemId:target.id,step:'card_resume',status:'started',
        message:continuation,detail:{...detail,sequence:target.sequence}})]);
    return continuation;
  });
}
