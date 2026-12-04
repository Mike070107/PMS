import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createHash } from 'node:crypto';
import { TenantConfig } from '../../entities/tenant-config.entity';
import type { TaxItem } from './baiwang-invoice';

export interface BaiwangSettings {loginPhone:string;sellerTaxId:string;catalog:Record<string,TaxItem>;issuingEnabled?:boolean}
export const products:Record<string,string>={'01':'物业管理费','14':'车辆管理费','04':'泊位费',access_card:'IC卡'};
const key='baiwang_invoice_account';
export function environmentAccount(tenant:number):BaiwangSettings {
  return JSON.parse(process.env.BAIWANG_TENANTS||'{}')[tenant]??{loginPhone:'',sellerTaxId:'',catalog:{},issuingEnabled:false};
}
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');

@Injectable()
export class BaiwangAccounts {
  constructor(@InjectRepository(TenantConfig) private readonly repo:Repository<TenantConfig>){}
  async tenantName(tenant:number):Promise<string>{
    const [row]=await this.repo.query('SELECT name FROM tenants WHERE id=$1',[tenant]);
    return row?.name??'';
  }
  async read(tenant:number){
    const stored=await this.repo.findOne({where:{tenantId:tenant,key}});
    const account=(stored?.value as unknown as BaiwangSettings)??environmentAccount(tenant);
    return {account,revision:digest(account),stored:!!stored};
  }
  async save(tenant:number,user:number,body:any){
    if(!body||typeof body.revision!=='string'||typeof body.issuingEnabled!=='boolean'||!body.catalog||typeof body.catalog!=='object')throw new BadRequestException('请重新读取开票账号配置');
    const before=await this.read(tenant);
    if(body.revision!==before.revision)throw new ConflictException('配置已被修改，请重新读取');
    const text=(value:unknown,max:number)=>{
      if(typeof value!=='string'||value.length>max)throw new BadRequestException('配置字段格式错误');
      return value.trim();
    };
    const loginPhone=text(body.loginPhone,11),sellerTaxId=text(body.sellerTaxId,20).toUpperCase(),enabled=body.issuingEnabled;
    if((enabled||loginPhone)&&!/^1\d{10}$/.test(loginPhone))throw new BadRequestException('请填写正确的百旺登录手机号');
    if((enabled||sellerTaxId)&&!/^(?:[0-9A-Z]{15}|[0-9A-Z]{17,18}|[0-9A-Z]{20})$/.test(sellerTaxId))throw new BadRequestException('请核对销售方纳税人识别号');
    const catalog={...before.account.catalog};
    for(const [code,spmc] of Object.entries(products)){
      const row=body.catalog[code]??{};
      const spmcJc=text(row.spmcJc??'',100),spbm=text(row.spbm??'',19),rateBps=row.rateBps??0;
      if((spbm&&!/^\d{19}$/.test(spbm))||!Number.isInteger(rateBps)||rateBps<0||rateBps>10000||enabled&&(!spbm||!spmcJc||!rateBps))throw new BadRequestException('请核对'+spmc+'的百旺商品简称、19 位编码及税率');
      const catalogName=text(row.spmc??before.account.catalog[code]?.spmc??spmc,100);
      if(!catalogName)throw new BadRequestException('请核对'+spmc+'的百旺商品档案名称');
      catalog[code]={...(row.id?{id:text(row.id,80)}:{}),spmc:catalogName,spmcJc,spbm,rateBps};
    }
    catalog['16']={...catalog['04']};
    const account={loginPhone,sellerTaxId,catalog,issuingEnabled:enabled};
    const values=[tenant,key,JSON.stringify(account),user];
    const rows=before.stored
      ? await this.repo.query('UPDATE tenant_configs SET value=$3,updated_by=$4,updated_at=now() WHERE tenant_id=$1 AND key=$2 AND value=$5::jsonb RETURNING id',[...values,JSON.stringify(before.account)])
      : await this.repo.query('INSERT INTO tenant_configs(tenant_id,key,value,created_by,updated_by) VALUES($1,$2,$3,$4,$4) ON CONFLICT(tenant_id,key) DO NOTHING RETURNING id',values);
    // TypeORM 的 PostgreSQL UPDATE 返回 [rows, affected]。
    if((Array.isArray(rows[0])?rows[0]:rows).length!==1)throw new ConflictException('配置已被修改，请重新读取');
    return this.read(tenant);
  }
}
