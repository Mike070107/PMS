import { Column, Entity, Index } from 'typeorm';
import { TenantEntity } from '../common/base.entity';
import type {
  Evidence,
  PatrolRule,
  Sample,
} from '../modules/patrol/patrol-rules';
@Entity('patrol_groups')
@Index('patrol_groups_unit_name', ['tenantId', 'communityId', 'name'], {
  unique: true,
})
export class PatrolGroup extends TenantEntity {
  @Column({ type: 'int' }) communityId: number;
  @Column({ length: 80 }) name: string;
  @Column({ type: 'jsonb' }) members: number[];
}
@Entity('patrol_plans')
@Index('patrol_plans_scope', ['tenantId', 'communityId'])
export class PatrolPlan extends TenantEntity {
  @Column({ type: 'int' }) communityId: number;
  @Column({ length: 100 }) name: string;
  @Column({ type: 'jsonb' }) rule: PatrolRule;
  @Column({ type: 'jsonb' }) members: number[];
  @Column({ type: 'jsonb' }) groupNames: string[];
  @Column({ type: 'date' }) date: string;
  @Column({ length: 5 }) start: string;
  @Column({ length: 5 }) end: string;
  @Column({ length: 12 }) repeat: string;
}
@Entity('patrol_tasks')
@Index('patrol_tasks_plan_date', ['planId', 'date'], { unique: true })
export class PatrolTask extends TenantEntity {
  @Column({ type: 'int' }) planId: number;
  @Column({ type: 'date' }) date: string;
  @Column({ type: 'int', nullable: true }) winner: number | null;
}
@Entity('patrol_runs')
@Index('patrol_runs_task', ['tenantId', 'taskId'])
export class PatrolRun extends TenantEntity {
  @Column({ type: 'int' }) taskId: number;
  @Column({ type: 'int' }) employee: number;
  @Column({ length: 100 }) employeeName: string;
  @Column({ type: 'timestamptz', nullable: true }) finished: Date | null;
  @Column({ type: 'jsonb', default: () => "'[]'" }) samples: Sample[];
  @Column({ type: 'jsonb', default: () => "'[]'" }) events: Evidence[];
}
