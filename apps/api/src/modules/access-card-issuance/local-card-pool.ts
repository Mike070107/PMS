import { EntityManager } from 'typeorm';
import { AccessCardIssueItem, AccessCardLegacyCardCheck } from '../../entities';
import { indexedCard } from './legacy-card-index';
import { legacyDuplicateCardMessage } from './access-card-routing';

type Pool = { pool_first: number; pool_last: number; fresh: boolean };

export async function cardPool(em: EntityManager, tenantId: number, lock = false): Promise<Pool | null> {
  const [row] = await em.query(`SELECT s.*, last_full_at IS NOT NULL AND
    last_completed_at > clock_timestamp()-interval '5 minutes' AS fresh
    FROM access_card_index_sync s WHERE tenant_id=$1${lock ? ' FOR UPDATE' : ''}`, [tenantId]);
  if (!row || !Number.isInteger(row.pool_first) || !Number.isInteger(row.pool_last) ||
      row.pool_first < 1 || row.pool_first > row.pool_last || row.pool_last > 65535) return null;
  return row;
}

// Caller holds the tenant sync row until the allocation ledger has been saved.
// Exclude historical numbers even when their source spelling includes leading zeroes.
async function freeNumber(em: EntityManager, tenantId: number, pool: Pool): Promise<number | null> {
  const [row] = await em.query(`SELECT n FROM generate_series($2::int,$3::int) AS numbers(n)
    WHERE NOT EXISTS (SELECT 1 FROM access_card_legacy_card_checks c
      WHERE c.tenant_id=$1 AND c.allocated_ic_no=n)
    AND n::text NOT IN (SELECT ltrim(trim(ic_no),'0') FROM access_card_legacy_index
      WHERE tenant_id=$1 AND ic_no IS NOT NULL)
    ORDER BY n LIMIT 1`, [tenantId, pool.pool_first, pool.pool_last]);
  return row?.n ?? null;
}

type Decision = { check: AccessCardLegacyCardCheck } | { blocked: string };

// Called inside the issuing transaction, with the current item locked. The sync
// lock serializes readers with both index ingestion and other issuing stations.
export async function prepareCardCheck(em: EntityManager, item: AccessCardIssueItem, uid: string): Promise<Decision> {
  const tenantId = item.tenantId;
  const pool = await cardPool(em, tenantId, true);
  if ((await em.query("SELECT to_regclass('access_card_desk') present"))[0]?.present) {
    const [retiring]=await em.query("SELECT 1 FROM access_card_desk WHERE tenant_id=$1 AND uid=$2 AND cancelling AND stage<>'done'",[tenantId,uid]);
    if(retiring)return {blocked:'此卡尚未完成注销，请在门禁发卡页继续注销。'};
  }
  const repo = em.getRepository(AccessCardLegacyCardCheck);
  const prior = await repo.findOne({ where: { tenantId, itemId: item.id }, lock: { mode: 'pessimistic_write' } });
  if (pool?.fresh) {
    const matches = await indexedCard(em, tenantId, uid);
    if (matches.length) return { blocked: legacyDuplicateCardMessage(matches) };
  }
  const [other] = await em.query(`SELECT i.id FROM access_card_issue_items i
    LEFT JOIN access_card_legacy_card_checks c ON c.item_id=i.id AND c.tenant_id=i.tenant_id
    WHERE i.tenant_id=$1 AND i.id<>$2 AND (i.ic_card_no=$3 OR
      (c.ic_card_no=$3 AND c.status IN ('pending','clear') AND
       (i.lease_expires_at>now() OR i.card_status IN ('uid_read','writing'))))
    LIMIT 1`, [tenantId, item.id, uid]);
  if (other) return { blocked: `IC 卡号 ${uid} 已在其他任务办理，请核对办理记录或换卡。` };
  if (prior?.icCardNo === uid && (prior.status !== 'clear' ||
      (prior.checkedAt && Date.now() - prior.checkedAt.getTime() < 300000))) return { check: prior };

  // Replacing a scan also changes checkId. A delayed .80 reply cannot clear the new card.
  if (prior) await repo.delete({ id: prior.id, tenantId });
  const requestedAt = new Date();
  const number = pool?.fresh ? await freeNumber(em, tenantId, pool) : null;
  const check = await repo.save(repo.create({
    tenantId, itemId: item.id, icCardNo: uid, status: number ? 'clear' : 'pending',
    allocatedIcNo: number, requestedAt, checkedAt: number ? new Date() : null,
    matches: [], leaseAgentKey: null, leaseExpiresAt: null, lastError: null,
    createdBy: null, updatedBy: null,
  }));
  return { check };
}
