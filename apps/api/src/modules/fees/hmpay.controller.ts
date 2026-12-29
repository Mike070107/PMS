import { HmpaySessionStore } from './hmpay-session.store';
import { BadRequestException, Body, Controller, Post, UseGuards } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../access/permissions.guard';
import { inspect, sourceFor, sourceKey, targetHash } from './hmpay';

@Controller('fees/hmpay')
export class HmpayController {
  constructor(
    private db: DataSource,
    private store: HmpaySessionStore,
  ) {}
  @Post('check')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermission(['business', 'fees'], 'edit')
  async check(@CurrentUser() u: AuthUser, @Body() b: any) {
    const c = sourceFor(u);
    if (!c) return { state: 'disabled' };
    if (
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(b?.id) ||
      !Number.isSafeInteger(b.amount) ||
      b.amount < 1 ||
      b.amount > 2147483647
    )
      throw new BadRequestException();
    const now = Date.now(),
      source = sourceKey(c);
    if (!(await this.store.enabled(c.tenant))) return { state: 'server_pending' };
    return this.db.transaction(async (m) => {
      const [s] = await m.query(
        `INSERT INTO hmpay_sessions(id,source,actor,amount,started,touched,target) VALUES($1,$2,$3,$4,$5,$5,$6)
    ON CONFLICT(id) DO UPDATE SET touched=excluded.touched WHERE hmpay_sessions.actor=$3 AND hmpay_sessions.source=$2 AND hmpay_sessions.amount=$4 AND hmpay_sessions.target=$6 RETURNING *`,
        [b.id, source, u.id, b.amount, now, targetHash(b.target)],
      );
      if (!s) throw new BadRequestException();
      const r = await inspect(m, c, s, now),
        p = r.payment;
      if (['offline', 'error', 'login'].includes(r.state)) return { state: 'server_' + r.state };
      if (p && !s.candidate)
        await m.query('UPDATE hmpay_sessions SET candidate=$2 WHERE id=$1', [s.id, p.trx]);
      if (p && s.candidate && s.candidate !== p.trx) return { state: 'ambiguous' };
      if (r.state === 'prior') return r;
      return p
        ? { state: r.state, method: p.method, paid: p.paid, tail: p.trx.slice(-4) }
        : { state: r.state, amount: r.amount };
    });
  }
}
