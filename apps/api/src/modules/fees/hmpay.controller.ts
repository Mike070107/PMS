import { HmpayPortal } from './hmpay-portal';
import { HmpaySessionStore } from './hmpay-session.store';
import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../access/permissions.guard';
import { CurrentAccess } from '../access/current-access.decorator';
import type { ResolvedAccess } from '../access/access.service';
import { config, sourceKey } from './hmpay';

@Controller('fees/hmpay')
export class HmpayController {
  constructor(
    private db: DataSource,
    private store: HmpaySessionStore,
    private portal: HmpayPortal,
  ) {}
  @Post('check')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermission(['business', 'fees'], 'edit')
  async check(
    @CurrentUser() u: AuthUser,
    @Body() body?: { houseId?: number },
    @CurrentAccess() access?: ResolvedAccess,
  ) {
    const c = config();
    // 查账只依据 PMS 收费权限、租户及管理处范围。商户登录由服务端共用。
    if (!c || c.tenant !== u.tenantId) return { state: 'disabled' };
    const houseId = body?.houseId;
    // 顶栏可以是全部管理处。按实际房屋收窄范围，不能用房屋覆盖显式选择或放宽授权。
    if (c.office && houseId !== undefined) {
      if (
        !access ||
        !Number.isSafeInteger(houseId) ||
        houseId <= 0 ||
        (u.actingOfficeId != null && u.actingOfficeId !== c.office)
      )
        return { state: 'disabled' };
      const [house] = await this.db.query(
        `SELECT co.id AS community_id FROM houses h
         JOIN buildings b ON b.tenant_id=h.tenant_id AND b.id=h.building_id
         JOIN communities co ON co.tenant_id=h.tenant_id AND co.id=b.community_id
         LEFT JOIN communities parent ON parent.tenant_id=co.tenant_id AND parent.id=co.parent_id
         JOIN management_offices o ON o.tenant_id=h.tenant_id AND o.id=COALESCE(co.office_id,parent.office_id)
         WHERE h.tenant_id=$1 AND h.id=$2 AND o.id=$3 AND o.enabled`,
        [c.tenant, houseId, c.office],
      );
      if (!house || (!access.scopeAll && !access.communityIds?.includes(house.community_id)))
        return { state: 'disabled' };
    } else if (c.office) {
      // 无房屋的收款入口仍需经过 AccessService 核实的管理处范围。
      if (access?.actingOfficeId !== c.office || !access.communityIds?.length)
        return { state: 'disabled' };
    } else if (u.actingOfficeId != null) {
      return { state: 'disabled' };
    }
    if (!(await this.store.enabled(c.tenant))) return { state: 'server_pending' };
    this.portal.requestLatest();
    const [feed] = await this.db.query('SELECT checked,state,rows FROM hmpay_feed WHERE source=$1', [
      sourceKey(c),
    ]);
    if (feed?.state === 'login') return { state: 'server_login' };
    if (!feed || Date.now() - Number(feed.checked) > 10000) return { state: 'server_offline' };
    if (feed.state !== 'ok') return { state: 'server_error' };
    const row = feed.rows[0];
    if (!row) return { state: 'waiting' };
    return { state: 'latest', paid: row.paid, amount: row.amount, method: row.method };
  }
}
