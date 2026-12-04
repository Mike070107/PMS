import { BadRequestException, BadGatewayException, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { BaiwangAccounts, BaiwangSettings, environmentAccount } from './baiwang-accounts';
import { buildOrdinaryInvoice, ExpectedInvoice, Seller, TaxItem, verifyInvoiceRecord } from './baiwang-invoice';

import { catalogRows, productTerm } from './baiwang-products';

type Session = Map<string,string>;
const origin = 'https://yun.baiwangjs.com';
const unavailable = () => new BadGatewayException('百旺未返回可核验的回执，请核对后台连接');
@Injectable()
export class BaiwangClient {
  constructor(@Optional() private readonly accounts?:BaiwangAccounts){}
  private readonly active = new Map<number,{identity:string;jar:Session}>();
  private readonly pending = new Map<number,{phone:string; userId:number; jar:Session; since:number; ready:boolean}>();

  async enabled(tenant:number) {
    try { return (await this.settings(tenant)).issuingEnabled===true; }
    catch { return false; }
  }
  async settings(tenant:number):Promise<BaiwangSettings> {
    const config=this.accounts?(await this.accounts.read(tenant)).account:environmentAccount(tenant);
    if (!config?.sellerTaxId || !/^1\d{10}$/.test(config.loginPhone) || !config.catalog)
      throw new ServiceUnavailableException('本租户尚未配置百旺销方、登录手机与收费项目');
    return config;
  }
  private async request(jar: Session, path: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers);
    headers.set('X-Requested-With','XMLHttpRequest');
    headers.set('Referer',origin + (path.startsWith('/portal/manage/') ? '/portal/manage/loginYp.html' : '/portal/manage/mainYp.html'));
    headers.set('Cookie',Array.from(jar, ([key,value]) => key + '=' + value).join('; '));
    const response = await fetch(origin + path, {...options, headers, redirect:'manual',signal:AbortSignal.timeout(12000)});
    const location=response.headers.get('location');
    if (path.startsWith('/ykp/') && (response.status===401 ||
        (response.status>=300 && response.status<400 && location && /(?:^|\/)loginYp\.html(?:[?#]|$)/i.test(location)))) {
      for(const [tenant,session] of this.active) if(session.jar===jar)this.active.delete(tenant);
      throw new ServiceUnavailableException('百旺登录已失效，请在开票账号配置中重新进行短信认证');
    }
    if (!response.ok) throw unavailable();
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';',1)[0], index = pair.indexOf('=');
      if (index > 0) jar.set(pair.slice(0,index),pair.slice(index+1));
    }
    return response;
  }
  private async json(jar: Session, path: string, body?: unknown) {
    const options = body === undefined ? {} : {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)};
    const response = await this.request(jar,path,options);
    try { return await response.json() as Record<string,any>; } catch { throw unavailable(); }
  }
  async connected(tenant:number) {
    try { await this.seller(tenant);return true } catch { return false }
  }
  private async session(tenant:number) {
    const settings=await this.settings(tenant),session=this.active.get(tenant);
    if(!session||session.identity!==settings.loginPhone+'|'+settings.sellerTaxId)throw new ServiceUnavailableException('百旺后台需要短信登录');
    return session.jar;
  }
  async sendCode(tenant: number, userId: number) {
    const phone = (await this.settings(tenant)).loginPhone;
    if (Date.now() - (this.pending.get(tenant)?.since ?? 0) < 60000) throw new BadRequestException('验证码已请求，请稍后再试');
    const attempt = {phone,userId,jar:new Map<string,string>(),since:Date.now(),ready:false};
    this.pending.set(tenant,attempt);
    await (await this.request(attempt.jar,'/portal/manage/loginYp.html')).arrayBuffer();
    const response = await this.request(attempt.jar,'/portal/manage/sendSmsCode.do',{method:'POST',body:new URLSearchParams({username:phone})});
    const result = await response.json() as {code?: number};
    if (result.code !== 1) throw unavailable();
    attempt.ready = true;
    return {sent:true};
  }
  async login(tenant: number, userId: number, code: string) {
    const attempt = this.pending.get(tenant);
    if (!attempt?.ready || attempt.userId !== userId || attempt.phone !== (await this.settings(tenant)).loginPhone ||
        Date.now()-attempt.since > 600000 || !/^\d{4,8}$/.test(code))
      throw new BadRequestException('请核对本次短信登录请求与验证码');
    const result = await this.json(attempt.jar,'/portal/manage/login.do',{username:attempt.phone,smsCode:code,loginType:'sms'});
    if (result.code !== 1 || !result.data?.USERID) throw unavailable();
    const auth = result.data;
    for (const [name,value] of Object.entries({QX_USER:JSON.stringify(auth),USER_SEQ:String(auth.USERID),FIRST_ENTER:'1',CURRENT_QY_ID:auth.CURRENT_QY_ID})) {
      if (value != null) attempt.jar.set(name,encodeURIComponent(String(value)));
    }
    const seller=await this.seller(tenant,attempt.jar);
    if (this.pending.get(tenant) !== attempt) throw new BadRequestException('短信登录请求已更新');
    this.active.set(tenant,{identity:attempt.phone+'|'+seller.xsfNsrsbh,jar:attempt.jar});
    this.pending.delete(tenant);
    return {connected:true};
  }
  async seller(tenant:number,jar?:Session):Promise<Seller> {
    jar??=await this.session(tenant);
    const {code,data} = await this.json(jar,'/ykp/elec/queryElecQyxx.do');
    if (code !== 0 || !data?.xsfMc || data.xsfNsrsbh !== (await this.settings(tenant)).sellerTaxId ||
        !data.qyId || !data.sksbh) throw new BadGatewayException('百旺当前销方与本租户配置不匹配');
    if (String(data.openMac) === '1') throw new ServiceUnavailableException('百旺要求使用已绑定设备');
    return {xsfMc:data.xsfMc,xsfNsrsbh:data.xsfNsrsbh,qyId:String(data.qyId),sksbh:String(data.sksbh)};
  }
  async orderId(tenant: number) {
    // 调用方已核对销方。仅申请业务标识，提交开票时再次核对当前租户账号。
    const session=this.active.get(tenant);
    if(!session)throw new ServiceUnavailableException('百旺后台需要短信登录');
    const r = await this.json(session.jar,'/ykp/elec/getFpkjid.do');
    if (r.code !== 0 || !['number','string'].includes(typeof r.data) || !/^[\w-]{1,80}$/.test(String(r.data)) ||
        (typeof r.data === 'number' && !Number.isSafeInteger(r.data))) throw unavailable();
    return String(r.data);
  }
  async products(tenant: number, term: string) {
    const params=new URLSearchParams({tspz:'00',fplxdm:'02',term:productTerm(term)});
    // 同百旺数电普票项目栏，jQuery autocomplete 发起带 term 的 GET。
    const jar=await this.session(tenant);
    const result=await this.json(jar,'/ykp/order/autoCompleteProductInfo.do?'+params.toString());
    return catalogRows(result);
  }
  async customers(tenant:number,name:string):Promise<{name:string;taxId:string}[]> {
    await this.seller(tenant);
    const r=await this.json(await this.session(tenant),'/ykp/khgl/queryKhList.do',{pageNo:1,pageSize:10,khmc:name,id:''});
    if(r.code!==0||!Array.isArray(r.data?.data))throw unavailable();
    const unique=new Map<string,{name:string;taxId:string}>();
    for(const row of r.data.data){
      const customer=String(row.khmc??'').trim(),taxId=String(row.nsrsbh??'').trim().toUpperCase();
      if(customer.includes(name)&&/^(?:[A-Z0-9]{15}|[A-Z0-9]{17,18}|[A-Z0-9]{20})$/.test(taxId))unique.set(customer+'|'+taxId,{name:customer,taxId});
    }
    return [...unique.values()].slice(0,10);
  }
  async submit(tenant: number, id: string, invoice: ReturnType<typeof buildOrdinaryInvoice>) {
    const current=await this.settings(tenant);
    if(current.sellerTaxId!==invoice.xsfNsrsbh)throw new BadRequestException('销方已变更，请核对原订单');
    if (current.issuingEnabled !== true) throw new ServiceUnavailableException('本租户未启用正式开具');
    const result = await this.json(await this.session(tenant),'/ykp/elec/applyElecInvoice.do',{...invoice,id});
    return result.code === 0;
  }
  async result(tenant: number, id: string) {
    const r = await this.json(await this.session(tenant),'/ykp/elec/queryInvRes.do?id='+encodeURIComponent(id));
    if (r.code !== 0) return null;
    const number = r.data?.qdfphm || r.data?.fpHm, day = String(r.data?.kprq || '').slice(0,10);
    if (typeof number !== 'string' || !/^\d{20}$/.test(number) || !/^\d{4}-\d\d-\d\d$/.test(day)) return null;
    return {number,day};
  }
  async record(tenant: number, expected: ExpectedInvoice) {
    const r = await this.json(await this.session(tenant),'/ykp/stats/invoiceComputeList.do',{
      pageNo:1,pageSize:10,startTime:expected.day,endTime:expected.day,elecBz:2,qdfphm:expected.number});
    if (r.code !== 0 || !Array.isArray(r.data?.data)) throw unavailable();
    return verifyInvoiceRecord(r.data.data,expected);
  }
}
