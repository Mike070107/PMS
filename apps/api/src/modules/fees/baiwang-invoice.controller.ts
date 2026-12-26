import { Body, Controller, Get, Header, Param, ParseIntPipe, Post, Query, StreamableFile, UseGuards } from '@nestjs/common';
import { IsInt, Min, Max, IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../access/permissions.guard';
import { CurrentAccess } from '../access/current-access.decorator';
import { ResolvedAccess } from '../access/access.service';
import { BaiwangClient } from './baiwang-client';
import { InvoiceBuyer } from './baiwang-invoice';
import { invoicePrintHtml } from './baiwang-original';
import { BaiwangInvoiceService, invoiceTenant } from './baiwang-invoice.service';

class BuyerDto implements InvoiceBuyer {
  @IsOptional() @Matches(/^[\w-]{1,80}$/) productId?: string;
  @IsOptional() @IsString() @MaxLength(100) productTerm?: string;
  @IsOptional() @IsString() @MaxLength(100) address?: string;
  @IsOptional() @IsString() @MaxLength(30) telephone?: string;
  @IsOptional() @IsString() @MaxLength(100) bank?: string;
  @IsOptional() @IsString() @MaxLength(50) account?: string;
  @IsOptional() @IsString() @MaxLength(200) note?: string;
  @IsIn(['person','company']) kind: 'person' | 'company';
  @IsString() @MaxLength(100) name: string;
  @IsOptional() @IsString() @MaxLength(20) taxId?: string;
  @IsOptional() @IsString() @MaxLength(85) email?: string;
  @IsOptional() @IsString() @MaxLength(11) phone?: string;
}
class ConfirmDto extends BuyerDto { @Matches(/^[0-9a-f]{64}$/) hash: string; }
class PrintReceiptDto {
  @Matches(/^[a-f0-9]{32}$/) attempt:string;
  @Matches(/^\d{20}$/) number:string;
  @IsIn(['print','reprint']) kind:string;
  @IsIn(['sending','sent','unknown']) state:string;
  @IsOptional() @IsInt() @Min(1) @Max(2147483647) job?:number;
}
class LoginDto { @Matches(/^\d{4,8}$/) code: string; }

@Controller('fees/baiwang')
@UseGuards(JwtAuthGuard,PermissionsGuard)
export class BaiwangInvoiceController {
  constructor(private readonly invoices: BaiwangInvoiceService, private readonly client: BaiwangClient) {}
  @Header('Cache-Control','private, no-store')
  @Get('availability') @RequirePermission(['fees','business'],'edit')
  async availability(@CurrentUser() user:AuthUser) {
    return {enabled:await this.client.enabled(invoiceTenant(user))};
  }
  @Header('Cache-Control','private, no-store')
  @Get('cashier/:id') @RequirePermission(['fees','business'],'edit')
  defaults(@Param('id',ParseIntPipe) id:number,@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess){
    return this.invoices.defaults(id,u,a);
  }
  @Get('cashier/:id/products') @RequirePermission(['fees','business'],'edit')
  products(@Param('id',ParseIntPipe) id:number,@Query('term') term:string,@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess){
    return this.invoices.products(id,term??'',u,a);
  }
  @Get('cashier/:id/customers') @RequirePermission(['fees','business'],'edit')
  customers(@Param('id',ParseIntPipe) id:number,@Query('name') name:string,@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess){
    return this.invoices.customers(id,name,u,a);
  }
  @Post('cashier/:id/preview') @RequirePermission(['fees','business'],'edit')
  cashierPreview(@Param('id',ParseIntPipe) id:number,@Body() buyer:BuyerDto,@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess){
    return this.invoices.preview(id,buyer,u,a);
  }
  @Post('cashier/:id/confirm') @RequirePermission(['fees','business'],'edit')
  cashierConfirm(@Param('id',ParseIntPipe) id:number,@Body() buyer:ConfirmDto,@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess){
    return this.invoices.confirm(id,buyer,buyer.hash,u,a);
  }
  @Post('cashier/:id/reconcile') @RequirePermission(['fees','business'],'edit')
  cashierReconcile(@Param('id',ParseIntPipe) id:number,@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess){
    return this.invoices.reconcile(id,u,a);
  }
  @Post('cashier/:id/print-receipt') @RequirePermission(['fees','business'],'edit')
  printReceipt(@Param('id',ParseIntPipe) id:number,@Body() body:PrintReceiptDto,@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess){
    return this.invoices.printReceipt(id,body,u,a);
  }
  @Post('cashier/:id/pickup') @RequirePermission(['fees','business'],'view')
  @Header('Cache-Control','private, no-store')
  pickup(@Param('id',ParseIntPipe) id:number,@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess) {
    return this.invoices.pickup(id,u,a);
  }
  @Get('cashier/:id/original.pdf') @RequirePermission(['fees','business'],'view')
  @Header('Cache-Control','private, no-store')
  async cashierOriginal(@Param('id',ParseIntPipe) id:number,@CurrentUser() u:AuthUser,@CurrentAccess() a:ResolvedAccess){
    const pdf=await this.invoices.original(id,u,a);
    return new StreamableFile(pdf.bytes,{type:'application/pdf',disposition:'inline; filename="'+pdf.number+'.pdf"'});
  }
  @Post('connection/sms') @RequirePermission('invoice-account','edit')
  sms(@CurrentUser() user: AuthUser) { return this.client.sendCode(invoiceTenant(user),user.id); }
  @Post('connection/login') @RequirePermission('invoice-account','edit')
  login(@CurrentUser() user: AuthUser,@Body() body: LoginDto) { return this.client.login(invoiceTenant(user),user.id,body.code); }

  @Post('receipts/:receipt/preview') @RequirePermission(['fees','apartment-cashier'],'edit')
  preview(@Param('receipt') receipt: string,@Body() buyer: BuyerDto,@CurrentUser() user: AuthUser,@CurrentAccess() access: ResolvedAccess) {
    return this.invoices.preview(receipt,buyer,user,access);
  }
  @Post('receipts/:receipt/confirm') @RequirePermission(['fees','apartment-cashier'],'edit')
  confirm(@Param('receipt') receipt: string,@Body() buyer: ConfirmDto,@CurrentUser() user: AuthUser,@CurrentAccess() access: ResolvedAccess) {
    return this.invoices.confirm(receipt,buyer,buyer.hash,user,access);
  }
  @Post('receipts/:receipt/reconcile') @RequirePermission(['fees','apartment-cashier'],'view')
  reconcile(@Param('receipt') receipt: string,@CurrentUser() user: AuthUser,@CurrentAccess() access: ResolvedAccess) {
    return this.invoices.reconcile(receipt,user,access);
  }
  @Get('receipts/:receipt/original.pdf') @RequirePermission(['fees','apartment-cashier'],'view')
  @Header('Cache-Control','private, no-store')
  async original(@Param('receipt') receipt: string,@CurrentUser() user: AuthUser,@CurrentAccess() access: ResolvedAccess) {
    const pdf = await this.invoices.original(receipt,user,access);
    return new StreamableFile(pdf.bytes,{type:'application/pdf',disposition:'inline; filename="'+pdf.number+'.pdf"'});
  }
  @Get('receipts/:receipt/print-view') @RequirePermission(['fees','apartment-cashier'],'view')
  @Header('Content-Type','text/html; charset=utf-8')
  @Header('Cache-Control','private, no-store')
  @Header('Content-Security-Policy',"default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'self'")
  async printView(@Param('receipt') receipt: string,@CurrentUser() user: AuthUser,@CurrentAccess() access: ResolvedAccess) {
    const pdf = await this.invoices.original(receipt,user,access);
    return invoicePrintHtml(pdf.bytes);
  }
}
