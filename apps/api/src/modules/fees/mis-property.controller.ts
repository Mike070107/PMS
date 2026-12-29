import { Body,Controller,Get,Post,Query,UseGuards } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { CurrentAccess } from '../access/current-access.decorator';
import { ResolvedAccess } from '../access/access.service';
import { PermissionsGuard } from '../access/permissions.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { MisFeesService } from './mis-fees.service';
import { MisPostingConnector } from './mis-posting.connector';
import type { PropertyRange } from './mis-property-generation';

@Controller('fees/mis/property')
@UseGuards(JwtAuthGuard,PermissionsGuard)
export class PropertyGenerationController {
  constructor(private source:MisFeesService,private writer:MisPostingConnector){}

  @Get('months') @RequirePermission('fees','edit')
  preview(@Query() q:Record<string,string>,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess){
    return this.source.previewProperty({houseId:Number(q.houseId),first:q.first,months:Number(q.months)},user,access);
  }

  @Post('generate') @RequirePermission('fees','edit')
  async generate(@Body() input:PropertyRange & {token:string},@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess){
    const scope=await this.source.propertyScope(input,user,access);
    return this.writer.generateProperty(scope,input.token,user.tenantId!,user.id);
  }
}
