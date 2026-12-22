import { EntityManager, In } from 'typeorm';
import { AccessCardIssueEvent, AccessCardLegacyCardCheck } from '../../entities';

// 旧助手未在失败回执附带 UID。仅对确实已走到验卡的历史事件，用当时已完成的同卡查重补展示。
// 新回执显式保存字符串或 null，后续重试会复用查重行，不能拿它覆盖旧快照。
export async function withObservedCards(manager:EntityManager, tenantId:number, events:AccessCardIssueEvent[]) {
  const candidates=events.filter(e=>e.itemId && e.step==='card_write' && e.status==='failed' &&
    ['rejected_before_write','readback_mismatch'].includes(String(e.detail?.reason)) &&
    !('observedIcCardNo' in (e.detail||{})) &&
    typeof (e.detail?.cardTimingMs as Record<string,unknown>|undefined)?.['验卡']==='number');
  if (!candidates.length) return events;
  const checks=await manager.getRepository(AccessCardLegacyCardCheck).find({
    where:{tenantId,itemId:In(candidates.map(e=>e.itemId!)),status:'clear'},
    select:['itemId','icCardNo','checkedAt','allocatedIcNo'],
  });
  for (const e of candidates) {
    const check=checks.find(c=>c.itemId===e.itemId);
    if(check?.checkedAt && check.allocatedIcNo && check.checkedAt<=e.createdAt &&
       !events.some(r=>r.itemId===e.itemId && r.step==='card_retry' && r.createdAt>check.checkedAt! && r.createdAt<=e.createdAt))
      e.detail={...e.detail,observedIcCardNo:check.icCardNo};
  }
  return events;
}
