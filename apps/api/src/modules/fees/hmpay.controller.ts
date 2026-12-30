import { HmpayPortal } from './hmpay-portal';
import { HmpaySessionStore } from './hmpay-session.store';
import { Controller, Post, UseGuards } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../access/permissions.guard';
import { sourceFor, sourceKey } from './hmpay';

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
  async check(@CurrentUser() u: AuthUser) {
    const c = sourceFor(u);
    if (!c) return { state: 'disabled' };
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
