import { HmpaySessionStore } from './hmpay-session.store';
import {
  GoneException,
  BadRequestException,
  Body,
  Controller,
  Headers,
  Post,
  UseGuards,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../access/permissions.guard';
import { bearerToken } from '../access-card-issuance/agent-auth';
import { agentSource, inspect, normalize, sourceFor, sourceKey, targetHash } from './hmpay';

@Controller('fees/hmpay')
export class HmpayController {
  constructor(
    private db: DataSource,
    private store?: HmpaySessionStore,
  ) {}
  @Post('demand')
  async demand(@Headers('authorization') auth: string, @Body() b: any) {
    const c = agentSource(bearerToken(auth));
    if (c.merchant !== b?.merchant) throw new BadRequestException('河马付商户号不一致');
    if (await this.store?.enabled(c.tenant)) throw new GoneException('河马付已由 PMS 服务端查询');
    const [row] = await this.db.query(
      'SELECT EXISTS(SELECT 1 FROM hmpay_sessions WHERE source=$1 AND touched>$2) AS active',
      [sourceKey(c), Date.now() - 12000],
    );
    return { active: row.active };
  }
  @Post('feed')
  async feed(@Headers('authorization') auth: string, @Body() body: any) {
    const c = agentSource(bearerToken(auth)),
      source = sourceKey(c),
      now = Date.now();
    if (
      !['ok', 'login', 'error', 'overflow'].includes(body?.state) ||
      !Number.isSafeInteger(body.checked) ||
      body.checked > now + 3000 ||
      body.checked < now - 10000
    )
      throw new BadRequestException();
    const rows = body.state === 'ok' ? normalize(c, body.rows, now) : [];
    await this.db.transaction(async (m) => {
      if (this.store) {
        await m.query('SELECT 1 FROM hmpay_feed WHERE source=$1 FOR UPDATE', [source]);
        if (
          (
            await m.query("SELECT 1 FROM tenant_configs WHERE tenant_id=$1 AND key='hmpay_session_v1'", [
              c.tenant,
            ])
          ).length
        )
          throw new GoneException('已切换服务端');
      }
      await m.query(
        `INSERT INTO hmpay_feed(source,checked,state,rows) VALUES($1,$2,$3,$4)
   ON CONFLICT(source) DO UPDATE SET checked=excluded.checked,state=excluded.state,rows=excluded.rows WHERE hmpay_feed.checked<excluded.checked`,
        [source, body.checked, body.state, JSON.stringify(rows)],
      );
    });
    await this.db.query('DELETE FROM hmpay_sessions WHERE source=$1 AND touched<$2', [source, now - 600000]);
    return { ok: true };
  }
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
    const server = await this.store?.enabled(c.tenant);
    return this.db.transaction(async (m) => {
      const [s] = await m.query(
        `INSERT INTO hmpay_sessions(id,source,actor,amount,started,touched,target) VALUES($1,$2,$3,$4,$5,$5,$6)
    ON CONFLICT(id) DO UPDATE SET touched=excluded.touched WHERE hmpay_sessions.actor=$3 AND hmpay_sessions.source=$2 AND hmpay_sessions.amount=$4 AND hmpay_sessions.target=$6 RETURNING *`,
        [b.id, source, u.id, b.amount, now, targetHash(b.target)],
      );
      if (!s) throw new BadRequestException();
      const r = await inspect(m, c, s, now),
        p = r.payment;
      if (server && ['offline', 'error', 'login'].includes(r.state)) return { state: 'server_' + r.state };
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
