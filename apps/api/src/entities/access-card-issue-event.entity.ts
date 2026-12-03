import { Column, Entity, Index } from 'typeorm';
import { TenantEntity } from '../common/base.entity';

/**
 * 发卡节点记录：每张卡在每个步骤（识别、写卡、捷顺登记、门禁库、控制器、自动重试）
 * 都留下时间与成败，供办理记录/发卡详情按时间线展示。只追加，不覆盖。
 */
export type AccessCardIssueEventStatus = 'started' | 'succeeded' | 'failed' | 'waiting';

@Entity('access_card_issue_events')
@Index(['tenantId', 'batchId', 'createdAt'])
@Index(['tenantId', 'itemId', 'createdAt'])
export class AccessCardIssueEvent extends TenantEntity {
  @Column({ name: 'batch_id', type: 'int' })
  batchId: number;

  @Column({ name: 'item_id', type: 'int', nullable: true })
  itemId: number | null;

  /** card_inspect / card_write / legacy_sync / access_grant / access_retry ... */
  @Column({ type: 'varchar', length: 40 })
  step: string;

  @Column({ type: 'varchar', length: 20 })
  status: AccessCardIssueEventStatus;

  @Column({ type: 'varchar', length: 500, nullable: true })
  message: string | null;

  @Column({ type: 'jsonb', default: () => "'{}'" })
  detail: Record<string, unknown>;
}
