import {Body,Controller,Get,Put,UseGuards} from '@nestjs/common';
import {AuthUser,CurrentUser} from '../../common/current-user.decorator';
import {RequirePermission} from '../../common/require-permission.decorator';
import {JwtAuthGuard} from '../auth/jwt-auth.guard';
import {PermissionsGuard} from '../access/permissions.guard';
import {BaiwangAccounts} from './baiwang-accounts';
import {BaiwangClient} from './baiwang-client';
import {invoiceTenant} from './baiwang-invoice.service';

@Controller('fees/baiwang/account')
@UseGuards(JwtAuthGuard,PermissionsGuard)
export class BaiwangAccountController {
  constructor(private readonly accounts:BaiwangAccounts,private readonly client:BaiwangClient){}
  @Get() @RequirePermission('settings','view')
  async read(@CurrentUser() user:AuthUser){
    const tenant=invoiceTenant(user);
    return {...await this.accounts.read(tenant),tenantName:await this.accounts.tenantName(tenant),connected:await this.client.connected(tenant)};
  }
  @Put() @RequirePermission('settings','edit')
  async save(@Body() body:Record<string,unknown>,@CurrentUser() user:AuthUser){
    const tenant=invoiceTenant(user);
    await this.accounts.save(tenant,user.id,body);
    return this.read(user);
  }
}
