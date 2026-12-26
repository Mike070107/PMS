import { MigrationInterface, QueryRunner } from 'typeorm';

export class FixedBerth1798200000000 implements MigrationInterface {
  async up(q: QueryRunner) {
    // 已有同名规则（含停用）由管理员维护，保留原来的适用范围。
    await q.query(`INSERT INTO business_rules
      (tenant_id,community_id,service_type,name,billing_unit,unit_price_cents,config,enabled)
      SELECT DISTINCT r.tenant_id,r.community_id,'parking_monthly','置业泊位','month',15000,
        '{"vehicleClass":"置业泊位","priceMode":"monthly","monthlyPriceCents":15000,
          "discountCycleMonths":12,"discountMonths":0,"parkingTargets":["local:phase2_parking","deliyun:枫桦景苑"],"isDefault":false,
          "invoiceItem":"停车服务费","tiers":[{"months":1,"amountCents":15000},{"months":12,"amountCents":180000}]}'::jsonb,true
      FROM business_rules r JOIN communities c ON c.tenant_id=r.tenant_id AND c.id=r.community_id
      AND c.name IN ('枫桦景苑一期','枫桦景苑二期') WHERE r.service_type='parking_monthly' AND r.enabled AND r.community_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM business_rules e WHERE e.tenant_id=r.tenant_id
        AND e.community_id=r.community_id AND e.service_type=r.service_type
        AND (e.config->>'vehicleClass'='置业泊位' OR e.name='置业泊位'))`);
  }
  async down() {
    // 收费记录依赖规则 ID，回退应用时保留规则，按需在收费标准中停用。
  }
}
