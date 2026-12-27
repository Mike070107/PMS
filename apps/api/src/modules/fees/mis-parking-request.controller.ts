import { Body,Controller,Get,Param,Post,Query,UseGuards } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { CurrentAccess } from '../access/current-access.decorator';
import { ResolvedAccess } from '../access/access.service';
import { PermissionsGuard } from '../access/permissions.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ParkingRequestService, ParkingRequestInput } from './mis-parking-request.service';

@Controller('fees/mis/parking/requests')
@UseGuards(JwtAuthGuard,PermissionsGuard)
export class ParkingRequestController {
  constructor(private service:ParkingRequestService){}
  @Get() @RequirePermission(['fees','business','app:approve-business-manager','app:approve-manager'],'view')
  list(@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess,@Query('id') id?:string,@Query('pending') pending?:string){return this.service.visible(u,a,id,pending==='1');}
  @Post() @RequirePermission('fees','edit')
  submit(@Body() dto:ParkingRequestInput,@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess){return this.service.submit(dto,u,a);}
  @Post(':id/retry') @RequirePermission('fees','edit')
  retry(@Param('id') id:string,@Body() body:{stage?:string;token?:string},@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess){return this.service.retry(id,u,a,body);}
  @Post(':id/decision') @RequirePermission(['app:approve-business-manager','app:approve-manager'],'edit')
  decide(@Param('id') id:string,@Body() body:{approve:boolean;note:string},@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess){
    return this.service.decide(id,body.approve,body.note,u,a);
  }
}
