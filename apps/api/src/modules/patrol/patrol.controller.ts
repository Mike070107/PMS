import {
  Controller,
  Get,
  Post,
  UseGuards,
  Body,
  Param,
  Query,
  ParseIntPipe,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../access/permissions.guard';
import { CurrentUser, AuthUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { CurrentAccess } from '../access/current-access.decorator';
import { ResolvedAccess } from '../access/access.service';
import { PatrolService, PlanInput } from './patrol.service';
@Controller('patrol')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class PatrolController {
  constructor(private service: PatrolService) {}
  @Get('setup')
  @RequirePermission('patrol', 'view')
  setup(
    @CurrentUser() u: AuthUser,
    @CurrentAccess() a: ResolvedAccess,
    @Query('communityId') id: string,
  ) {
    return this.service.setup(u, a, Number(id));
  }

  @Post('groups')
  @RequirePermission('patrol', 'edit')
  group(
    @CurrentUser() u: AuthUser,
    @CurrentAccess() a: ResolvedAccess,
    @Body() v: Parameters<PatrolService['saveGroup']>[2],
  ) {
    return this.service.saveGroup(u, a, v);
  }

  @Post('plans')
  @RequirePermission('patrol', 'edit')
  publish(
    @CurrentUser() u: AuthUser,
    @CurrentAccess() a: ResolvedAccess,
    @Body() v: PlanInput,
  ) {
    return this.service.publish(u, a, v);
  }

  @Get('tasks')
  @RequirePermission('patrol', 'view')
  list(
    @CurrentUser() u: AuthUser,
    @CurrentAccess() a: ResolvedAccess,
    @Query('communityId') id: string,
  ) {
    return this.service.list(u, a, false, Number(id));
  }

  @Get('mobile/access')
  @RequirePermission('app:staff-login', 'view')
  mobileAccess(@CurrentAccess() a: ResolvedAccess) {
    return {
      patrol: !!a.pages['app:patrol']?.view,
      execute: !!a.pages['app:patrol']?.edit,
    };
  }

  @Get('mobile/tasks')
  @RequirePermission('app:patrol', 'view')
  mobile(@CurrentUser() u: AuthUser, @CurrentAccess() a: ResolvedAccess) {
    return this.service.list(u, a, true);
  }

  @Get('tasks/:id/report')
  @RequirePermission('patrol', 'view')
  report0(
    @CurrentUser() u: AuthUser,
    @CurrentAccess() a: ResolvedAccess,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.report(u, a, id, false);
  }

  @Get('mobile/tasks/:id/report')
  @RequirePermission('app:patrol', 'view')
  report1(
    @CurrentUser() u: AuthUser,
    @CurrentAccess() a: ResolvedAccess,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.report(u, a, id, true);
  }

  @Post('mobile/tasks/:id/start')
  @RequirePermission('app:patrol', 'edit')
  start(
    @CurrentUser() u: AuthUser,
    @CurrentAccess() a: ResolvedAccess,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.begin(u, a, id);
  }

  @Post('mobile/tasks/:id/record')
  @RequirePermission('app:patrol', 'edit')
  record(
    @CurrentUser() u: AuthUser,
    @CurrentAccess() a: ResolvedAccess,
    @Param('id', ParseIntPipe) id: number,
    @Body() v: Parameters<PatrolService['append']>[3],
  ) {
    return this.service.append(u, a, id, v);
  }
}
