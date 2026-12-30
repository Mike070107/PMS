import { Body, Controller, ForbiddenException, Get, Header, Post, UseGuards } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../access/permissions.guard';
import { config } from './hmpay';
import { HmpayPortal } from './hmpay-portal';
function scope(user: AuthUser) {
  const c = config();
  if (!c || c.tenant !== user.tenantId || (user.actingOfficeId != null && user.actingOfficeId !== c.office))
    throw new ForbiddenException('当前企业或管理处未绑定河马付');
  return c;
}
@Controller('fees/hmpay/account')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class HmpayAccountController {
  constructor(private portal: HmpayPortal) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('hmpay', 'edit')
  status(@CurrentUser() user: AuthUser) {
    return this.portal.status(scope(user));
  }
  @Get('today')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('hmpay', 'edit')
  today(@CurrentUser() user: AuthUser) {
    return this.portal.today(scope(user));
  }
  @Post()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('hmpay', 'edit')
  login(@CurrentUser() user: AuthUser, @Body() body: any) {
    return this.portal.login(scope(user), user.id, body);
  }
}
