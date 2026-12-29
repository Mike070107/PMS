import { BaiwangSessionStore, Binding } from './baiwang-session.store';
import { Logger, BadRequestException, BadGatewayException, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { BaiwangAccounts, BaiwangSettings, environmentAccount } from './baiwang-accounts';
import { buildOrdinaryInvoice, ExpectedInvoice, Seller, TaxItem, verifyInvoiceRecord } from './baiwang-invoice';

import { catalogRows, productTerm } from './baiwang-products';

class LoginRequired extends ServiceUnavailableException {}
type Session = Map<string,string>;
const origin = 'https://yun.baiwangjs.com';
const unavailable = () => new BadGatewayException('百旺未返回可核验的回执，请核对后台连接');
@Injectable()
export class BaiwangClient {
  constructor(@Optional() private readonly accounts?:BaiwangAccounts,
    @Optional() private readonly sessions?:BaiwangSessionStore){}
  private readonly bindings=new WeakMap<Session,Binding>();
  private readonly restoring=new Map<number,Promise<{jar:Session;verified:Seller}|undefined>>();
  private readonly logger=new Logger(BaiwangClient.name);
  private storageWarning() { this.logger.warn('百旺会话存储暂不可用，请检查数据库及设置加密密钥'); }
  private readonly active = new Map<number,{identity:string;jar:Session}>();
  private readonly pending = new Map<number,{phone:string; userId:number; jar:Session; since:number; ready:boolean}>();

  async enabled(tenant:number) {
    try { return (await this.settings(tenant)).issuingEnabled===true; }
    catch { return false; }
  }
  async settings(tenant:number):Promise<BaiwangSettings> {
    const config=this.accounts?(await this.accounts.read(tenant)).account:environmentAccount(tenant);
    if (!config?.sellerTaxId || !/^1\d{10}$/.test(config.loginPhone) || !config.catalog)
      throw new LoginRequired('本租户尚未配置百旺销方、登录手机与收费项目');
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
        (response.status>=300 && response.status<400 && location && /(?:^|\/)(?:loginYp\.html|ykp\/console\/manage|yhzx\/home\/login\.html)(?:[?#]|$)/i.test(location)))) {
      for(const [tenant,session] of this.active) if(session.jar===jar)this.active.delete(tenant);
      const binding=this.bindings.get(jar);
      if(binding)await this.sessions?.expire(binding).catch(()=>this.storageWarning());
      throw new LoginRequired('百旺登录已失效，请在开票账号配置中重新进行短信认证');
    }
    if (!response.ok) throw unavailable();
    let changed=false;
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';',1)[0], index = pair.indexOf('=');
      if(index<=0)continue;
      const name=pair.slice(0,index),value=pair.slice(index+1);
      if(/;\s*max-age\s*=\s*-?0+(?:;|$)/i.test(cookie)||!value)changed=jar.delete(name)||changed;
      else if(jar.get(name)!==value){jar.set(name,value);changed=true}
    }
    const binding=this.bindings.get(jar);
    // 外部业务已受理时，缓存刷新失败不能导致重新提交。
    if(changed&&binding)await this.sessions?.rotate(binding,jar).catch(()=>this.storageWarning());
    return response;
  }
  private async json(jar: Session, path: string, body?: unknown) {
    const options = body === undefined ? {} : {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)};
    const response = await this.request(jar,path,options);
    try { return await response.json() as Record<string,any>; } catch { throw unavailable(); }
  }
  async connectionState(tenant:number) {
    try { await this.seller(tenant);return {connected:true,connectionUnknown:false} }
    catch(error) { return {connected:false,connectionUnknown:!(error instanceof LoginRequired)} }
  }
  async connected(tenant:number) { return (await this.connectionState(tenant)).connected; }

  private async restore(tenant:number,identity:string) {
    const saved=await this.sessions?.load(tenant,identity);
    if(!saved)return;
    const {binding,jar}=saved;
    this.bindings.set(jar,binding);
    const verified=await this.seller(tenant,jar);
    const current=await this.settings(tenant);
    if(!this.active.has(tenant)&&identity===current.loginPhone+'|'+current.sellerTaxId)
      this.active.set(tenant,{identity,jar});
    return {jar,verified};
  }
  private async session(tenant:number) {
    return (await this.resolveSession(tenant)).jar;
  }
  private async resolveSession(tenant:number):Promise<{jar:Session;verified?:Seller}> {
    const settings=await this.settings(tenant);
    const identity=settings.loginPhone+'|'+settings.sellerTaxId;
    const current=this.active.get(tenant);
    if(current?.identity===identity)return {jar:current.jar};
    if(current)this.active.delete(tenant);
    let task=this.restoring.get(tenant);
    if(!task){
      task=this.restore(tenant,identity).finally(()=>this.restoring.delete(tenant));
      this.restoring.set(tenant,task);
    }
    const checked=await task;
    const restored=this.active.get(tenant);
    if(restored?.identity!==identity)throw new LoginRequired('百旺后台需要短信登录');
    return checked?.jar===restored.jar ? checked : {jar:restored.jar};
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
    const identity=attempt.phone+'|'+seller.xsfNsrsbh;
    this.active.set(tenant,{identity,jar:attempt.jar});
    this.pending.delete(tenant);
    if(this.sessions){
      try { this.bindings.set(attempt.jar,await this.sessions.save(tenant,identity,attempt.jar)); }
      catch { this.storageWarning();return {connected:true,sessionSaved:false}; }
    }
    return {connected:true,sessionSaved:this.sessions ? true : undefined};
  }
  async seller(tenant:number,jar?:Session,forInvoice=false):Promise<Seller> {
    if(!jar){
      const session=await this.resolveSession(tenant);
      if(session.verified&&!forInvoice)return session.verified;
      jar=session.jar;
    }
    const {code,data} = await this.json(jar,'/ykp/elec/queryElecQyxx.do');
    if (code !== 0 || !data?.xsfMc || data.xsfNsrsbh !== (await this.settings(tenant)).sellerTaxId ||
        !data.qyId || !data.sksbh) throw new BadGatewayException('百旺当前销方与本租户配置不匹配');
    if (String(data.openMac) === '1') throw new ServiceUnavailableException('百旺要求使用已绑定设备');
    let details:Partial<Seller>={};
    if(forInvoice&&!String(data.xsfDz??'').trim()){
      // 百旺正式开票页将企业身份和销方地址簿分开查询，必须使用同一会话。
      const response=await this.json(jar,'/ykp/elec/queryElecXhdw.do');
      if(response.code!==0||!Array.isArray(response.data))throw new BadGatewayException('百旺销方资料读取失败，请重新预览');
      const rows=response.data.filter(row=>row&&String(row.qyid)===String(data.qyId)&&
        data.loginid!=null&&String(data.loginid).trim()&&String(row.loginid)===String(data.loginid));
      const defaults=rows.filter(row=>String(row.mrbs)==='1');
      const selected=defaults.length===1?defaults[0]:rows.length===1?rows[0]:undefined;
      if(!selected||typeof selected.xsfDz!=='string'||!selected.xsfDz.trim())
        throw new BadRequestException('请在百旺核对本企业销方资料，设置唯一默认地址后重新预览，尚未提交开票');
      const field=(value:unknown)=>typeof value==='string'?value.trim():'';
      details={xsfDz:selected.xsfDz.trim(),xsfDh:field(selected.xsfDh),xsfYh:field(selected.xsfYh),xsfZh:field(selected.xsfZh)};
    }
    return {...details,...(data.tbkp!=null && {tbkp:Number(data.tbkp),zdsh:Number(data.zdsh)}),xsfMc:data.xsfMc,...(typeof data.xsfDz==='string'&&data.xsfDz.trim()&&{xsfDz:data.xsfDz.trim()}),xsfNsrsbh:data.xsfNsrsbh,qyId:String(data.qyId),sksbh:String(data.sksbh)};
  }
  async orderId(tenant: number) {
    // 调用方已核对销方。仅申请业务标识，提交开票时再次核对当前租户账号。
    const r = await this.json(await this.session(tenant),'/ykp/elec/getFpkjid.do');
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
  async submit(tenant: number, id: string, invoice: ReturnType<typeof buildOrdinaryInvoice>, approved:number[]=[]) {
    const current=await this.settings(tenant);
    if(current.sellerTaxId!==invoice.xsfNsrsbh)throw new BadRequestException('销方已变更，请核对原订单');
    if (current.issuingEnabled !== true) throw new ServiceUnavailableException('本租户未启用正式开具');
    const payload = {...invoice,id,tspz:'00',synInvoice:0,spflxconfirm:'1',
      qrkj:approved.includes(-4)?'1':'0',tsqrkj:approved.includes(-5)?'1':'0',qrcekj:approved.includes(-100)?'1':'0'};
    const result = await this.json(await this.session(tenant),'/ykp/elec/applyElecInvoice.do',payload);
    if (result.code === 0) return {accepted:true};
    // 未知格式不能当作明确拒绝，也不能把原始票面、认证信息或调试文本带回前端。
    if (!Number.isSafeInteger(result.code)) throw unavailable();
    const detail = [result.renson,result.reason,result.message,result.msg].find(v =>
      typeof v==='string' && v.trim() && !['失败','操作失败','请求失败'].includes(v.trim()));
    const safe = typeof detail==='string' && !/密码|密钥|令牌|手机号为|购方名称为|公司|cookie|token|https?:|[<>@]/i.test(detail)
      ? detail.replace(/[A-Za-z0-9_.-]{5,}/g,'***').replace(/[\r\n\t]+/g,' ').trim().slice(0,140) : '';
    if(result.code===-100){
      const d=result.data??{};
      const allowed=String(d.sfcekp)==='1'&&!approved.includes(-100);
      const amount=(v:unknown)=>v!=null&&Number.isFinite(Number(v))?Number(v).toFixed(2):'未返回';
      const quota='开票限额 '+amount(d.szxe)+' 元，已开 '+amount(d.zje)+' 元，剩余 '+amount(d.syed)+' 元，本张 '+amount(d.bzje)+' 元。';
      return {accepted:false,challenge:allowed?-100:undefined,reason:quota+(allowed?'继续提交将超出限额，申报产生的税款由纳税人自行缴纳。':'百旺未允许超额开票，请在百旺核对限额。')};
    }
    const challenge=[-4,-5].includes(result.code)&&!approved.includes(result.code)?result.code:undefined;
    return {accepted:false,challenge,reason:'返回码 '+result.code+(safe?'，'+safe:'，百旺未提供可显示的原因')};
  }
  async result(tenant:number,id:string,createdDay?:string,sellerId?:string) {
    const seller=await this.seller(tenant);
    if(sellerId && seller.xsfNsrsbh!==sellerId)throw new BadRequestException('销方已变更，请核对原订单');
    const jar=await this.session(tenant);
    if(seller.tbkp==null || (seller.tbkp===1&&seller.zdsh===1)){
      const r=await this.json(jar,'/ykp/elec/queryInvRes.do?id='+encodeURIComponent(id));
      if(r.code===0 && r.data) {
        const hit=this.invoiceRef(r.data);
        if(hit)return hit;
      }
      if(r.code===-2||r.code===-3)throw new BadRequestException('百旺返回开票异常（'+r.code+'），请在百旺订单查询中核对原单，勿重复提交');
      if(seller.tbkp==null || !createdDay)return null;
    }
    if(!createdDay)return null;
    const end=new Date(Date.now()+28800000).toISOString().slice(0,10);
    for(let pageNo=1;pageNo<=20;pageNo++){
      const r=await this.json(jar,'/ykp/order/queryOrder.do',{pageNo,pageSize:100,startTime:createdDay,endTime:end,
        elecBz:1,qxxkdm:'1484',tspz:null});
      const rows:Record<string,any>[]=r.data?.data;
      if(r.code!==0||!Array.isArray(rows))throw unavailable();
      const matches=rows.filter(x=>x.id===id||x.fpqqlsh===id);
      if(matches.length>1)throw new BadGatewayException('百旺原订单不唯一，请人工核对');
      if(matches.length){
        const row=matches[0];
        if([3,7].includes(Number(row.status)))throw new BadRequestException('百旺订单异常，请核对原订单，勿重复开具');
        return Number(row.status)===2?this.invoiceRef(row):null;
      }
      if(!rows.length||pageNo*100>=Number(r.data.total)||rows.length<100)return null;
    }
    throw new BadGatewayException('百旺订单超过查询范围，请在百旺按原单核对');
  }
  private invoiceRef(row:Record<string,any>){
    const number=row.qdfphm||row.fpHm;
    const day=String(row.kprq||'').replace(/^(\d{4})(\d{2})(\d{2})(?:\d{6})?$/,'$1-$2-$3').slice(0,10);
    return typeof number==='string'&&/^\d{20}$/.test(number)&&/^\d{4}-\d{2}-\d{2}$/.test(day)?{number,day}:null;
  }
  async listIssued(tenant:number,from:string,to:string,page:number,pageSize:number,number?:string,buyer?:string){
    const seller=await this.seller(tenant);
    const r=await this.json(await this.session(tenant),'/ykp/stats/invoiceComputeList.do',{
      pageNo:page,pageSize,startTime:from,endTime:to,elecBz:2,...(number&&{qdfphm:number}),...(buyer&&{gmfMc:buyer})});
    if(r.code!==0||!Array.isArray(r.data?.data))throw unavailable();
    const rows=r.data.data.map((row:Record<string,any>)=>{
      const ref=this.invoiceRef(row);
      if(!ref||row.xsfNsrsbh!==seller.xsfNsrsbh||ref.day<from||ref.day>to||!Number.isSafeInteger(Math.round(Number(row.jshj)*100)))throw unavailable();
      return {...ref,amountCents:Math.round(Number(row.jshj)*100),buyer:String(row.gmfMc||''),issuedAt:String(row.kprq),
        ready:!!(row.pdf||row.gspdfdz)};
    });
    return {rows,total:Number(r.data.total??rows.length)};
  }
  async searchOriginal(tenant:number,day:string,number:string){
    const seller=await this.seller(tenant);
    const r=await this.json(await this.session(tenant),'/ykp/stats/invoiceComputeList.do',{
      pageNo:1,pageSize:10,startTime:day,endTime:day,elecBz:2,qdfphm:number});
    const rows=r.data?.data;
    if(r.code!==0||!Array.isArray(rows))throw unavailable();
    const matches=rows.filter(x=>this.invoiceRef(x)?.number===number&&this.invoiceRef(x)?.day===day&&x.xsfNsrsbh===seller.xsfNsrsbh);
    if(matches.length!==1||!matches[0].gmfMc)throw new BadGatewayException('未找到唯一匹配的百旺原票，请刷新后核对');
    const t=matches[0];
    return {link:t.pdf||t.gspdfdz,expected:{number,day,buyer:String(t.gmfMc),buyerTaxId:String(t.gmfNsrsbh||''),
      sellerTaxId:seller.xsfNsrsbh,amountCents:Math.round(Number(t.jshj)*100)}};
  }
  async record(tenant: number, expected: ExpectedInvoice) {
    const r = await this.json(await this.session(tenant),'/ykp/stats/invoiceComputeList.do',{
      pageNo:1,pageSize:10,startTime:expected.day,endTime:expected.day,elecBz:2,qdfphm:expected.number});
    if (r.code !== 0 || !Array.isArray(r.data?.data)) throw unavailable();
    return verifyInvoiceRecord(r.data.data,expected);
  }
}
