import {Body,Controller,Get,Param,ParseIntPipe,Post,Query,UseGuards} from '@nestjs/common';
import {AuthUser,CurrentUser} from '../../common/current-user.decorator';import {CurrentAccess} from '../access/current-access.decorator';import {ResolvedAccess} from '../access/access.service';import {RequirePermission} from '../../common/require-permission.decorator';import {JwtAuthGuard} from '../auth/jwt-auth.guard';import {PermissionsGuard} from '../access/permissions.guard';
import {BaiwangInvoiceService} from './baiwang-invoice.service';
import {MisPostingService} from './mis-posting.service';import {SettleParkingDto,CreateMisPostingDto,CheckMisPostingDto} from './mis-posting.dto';
@UseGuards(JwtAuthGuard,PermissionsGuard)
@Controller('fees/mis/postings')
export class MisPostingController{
 constructor(private readonly posting:MisPostingService,private readonly invoices:BaiwangInvoiceService){}
 @Get('parking-bills/:requestId') @RequirePermission('fees','view')
 readParkingBills(@Param('requestId') id:string,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess){
  return this.posting.readParkingBills(id,user,access);
 }
 @Post(':id/inspect-parking') @RequirePermission('fees','edit')
 inspectParking(@Param('id',ParseIntPipe) id:number,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess){
  return this.posting.inspectParking(id,user,access);
 }
 @Post('settle-parking') @RequirePermission('fees','edit')
 settle(@Body() dto:SettleParkingDto,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess){
  return this.posting.settleParking(dto,user,access);
 }
 @Post('preflight') @RequirePermission('fees','edit')
 preflight(@Body() dto:CheckMisPostingDto,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess){
  return this.posting.preflight(dto,user,access);
 }
 @Post() @RequirePermission('fees','edit')
 async create(@Body() dto:CreateMisPostingDto,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess){
  const row=await this.posting.create(dto,user,access);
  if(row.status==='paid'){
   if(row.externalSyncStatus==='mis_queued')this.posting.dispatchQueued(row.id);
   if(row.amountCents>0)this.invoices.dispatchPreview(row.id,user,access);
  }
  return this.posting.detail(row.id,user,access);
 }
 @Post(':id/retry') @RequirePermission('fees','edit')
 retry(@Param('id',ParseIntPipe) id:number|string,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess){return this.posting.retry(Number(id),user,access);}
 @Get('readiness') @RequirePermission('fees','view')
 readiness(@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess){return this.posting.readiness(user,access);}
 @Get('lookup') @RequirePermission('fees','view')
 lookup(@Query('key') key:string,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess){return this.posting.lookup(key,user,access);}
 @Get(':id') @RequirePermission('fees','view')
 detail(@Param('id',ParseIntPipe) id:number|string,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess){return this.posting.detail(Number(id),user,access);}
}
