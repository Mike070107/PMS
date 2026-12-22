import {ConflictException} from '@nestjs/common';
import {EntityManager,In} from 'typeorm';
import {AccessCardIssueBatch,AccessCardIssueEvent,AccessCardIssueItem,AccessCardLegacyCardCheck} from '../../entities';
import {uncertainCardWrites} from './card-write-rejection';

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
  const failure=await events.findOne({where:{tenantId,batchId,itemId,step:'card_write',message:In(uncertainCardWrites)},order:{id:'DESC'}});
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
