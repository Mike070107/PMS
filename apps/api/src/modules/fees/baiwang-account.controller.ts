import {BadRequestException,ConflictException,Query,Body,Controller,Get,Put,UseGuards} from '@nestjs/common';
import {AuthUser,CurrentUser} from '../../common/current-user.decorator';
import {RequirePermission} from '../../common/require-permission.decorator';
import {JwtAuthGuard} from '../auth/jwt-auth.guard';
import {PermissionsGuard} from '../access/permissions.guard';
import { resolveProduct } from './baiwang-products';
import {BaiwangAccounts,products} from './baiwang-accounts';
import {BaiwangClient} from './baiwang-client';
import {invoiceTenant} from './baiwang-invoice.service';

@Controller('fees/baiwang/account')
@UseGuards(JwtAuthGuard,PermissionsGuard)
export class BaiwangAccountController {
  constructor(private readonly accounts:BaiwangAccounts,private readonly client:BaiwangClient){}
  @Get() @RequirePermission('invoice-account','view')
  async read(@CurrentUser() user:AuthUser){
    const tenant=invoiceTenant(user);
    return {...await this.accounts.read(tenant),tenantName:await this.accounts.tenantName(tenant),connected:await this.client.connected(tenant)};
  }
  @Get('products') @RequirePermission('invoice-account','edit')
  async products(@Query('term') term:string,@CurrentUser() user:AuthUser){
    const tenant=invoiceTenant(user);
    await this.client.seller(tenant);
    return this.client.products(tenant,term??'');
  }
  @Put() @RequirePermission('invoice-account','edit')
  async save(@Body() body:Record<string,unknown>,@CurrentUser() user:AuthUser){
    const tenant=invoiceTenant(user);
    const before=await this.accounts.read(tenant);
    if (body?.revision!==before.revision) throw new ConflictException('配置已被修改，请重新读取');
    const catalog={...before.account.catalog};
    const selections=body.selections as Record<string,{id:string;term:string}>|undefined;
    // 旧页面可以保留原映射，只接受列表选择来更换商品。
    if(body.catalog!==undefined){
      const oldForm=body.catalog as Record<string,{spmcJc?:string;spbm?:string;rateBps?:number}>;
      if(!oldForm || typeof oldForm!=='object'||Object.entries(oldForm).some(([key,row])=>
        (!Object.hasOwn(products,key)&&key!=='16') || !row || (row.spmcJc??'')!==(catalog[key]?.spmcJc??'') ||
        (row.spbm??'')!==(catalog[key]?.spbm??'') || (row.rateBps??0)!==(catalog[key]?.rateBps??0)))
        throw new BadRequestException('请刷新页面，从百旺商品列表选择');
    }
    if(selections && (typeof selections!=='object'||Array.isArray(selections)||Object.keys(selections).some(k=>!Object.hasOwn(products,k))))
      throw new BadRequestException('收费项目选择无效');
    const enable=body.issuingEnabled===true && !before.account.issuingEnabled;
    if(enable || Object.keys(selections??{}).length){
      if(body.loginPhone!==before.account.loginPhone || body.sellerTaxId!==before.account.sellerTaxId)
        throw new BadRequestException('请先保存销方账号并完成短信认证，再选择商品');
      await this.client.seller(tenant);
      for(const key of Object.keys(products)){
        const ref=selections?.[key];
        if(!ref && !enable)continue;
        if(ref && (typeof ref.id!=='string' || !ref.id || typeof ref.term!=='string'))throw new BadRequestException('请选择百旺列表中的商品');
        const term=ref?.term??catalog[key]?.spmc;
        if(!term)throw new BadRequestException('请先绑定'+products[key]+'的百旺商品');
        const rows=await this.client.products(tenant,term);
        catalog[key]=resolveProduct(rows,ref?{productId:ref.id}:{},catalog[key]);
      }
    }
    await this.accounts.save(tenant,user.id,{...body,catalog});
    return this.read(user);
  }
}
