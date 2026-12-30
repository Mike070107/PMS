import { Logger, BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { AuthUser } from '../../common/current-user.decorator';
import { ResolvedAccess } from '../access/access.service';
import { FeesService } from './fees.service';
import { BaiwangClient } from './baiwang-client';
import { buildOrdinaryInvoice, InvoiceBuyer, Seller } from './baiwang-invoice';
import { issuePickup, readPickup } from './invoice-pickup';
import { naturalPersonTitle, resolveProduct } from './baiwang-products';
import { fetchOriginal } from './baiwang-original';
import { BusinessTransaction } from '../../entities/business-transaction.entity';
import { scopeCommunityIds } from '../access/scope.util';
import type { TaxItem } from './baiwang-invoice';
import { cashierCharge } from './cashier-invoice';

type Source = string | number;
function receiptKey(source: Source) {
  if(typeof source==='number')return '@cashier:'+source;
  if(source.startsWith('@cashier:'))throw new BadRequestException('请从原收款单操作');
  return source;
}

export function invoiceTenant(user: AuthUser) {
  if (!user.tenantId) throw new ForbiddenException('需要当前租户身份');
  return user.tenantId;
}
interface Order {
  created_day:string;confirm_code?:number;confirm_data?:{invoice:ReturnType<typeof buildOrdinaryInvoice>;approved:number[]};
  submit_outcome?:string; submit_reason?:string;
  archived: boolean; receipt_no: string; vendor_id: string; draft_hash: string; state: string; invoice_no: string | null;
  issue_day: string | null; amount_cents: string; buyer: string; buyer_tax_id: string; seller_tax_id: string;
}
function status(row: Order) {
  return {...(row.confirm_code&&row.confirm_data&&{buyer:row.buyer,lines:row.confirm_data.invoice.detailParam.map(x=>({name:x.spmc,rate:x.slv,amount:x.je}))}),challenge:row.confirm_code??undefined,ready:row.archived,outcome:row.submit_outcome,reason:row.submit_reason,receiptNo:row.receipt_no,hash:row.draft_hash,state:row.state,number:row.invoice_no,day:row.issue_day,amountCents:Number(row.amount_cents)};
}
@Injectable()
export class BaiwangInvoiceService {
  constructor(private readonly fees: FeesService, private readonly client: BaiwangClient, private readonly db: DataSource) {}

  private async transaction(id:number,tenant:number,access:ResolvedAccess,em?:EntityManager,readOriginal=false){
    if(!access||!Number.isSafeInteger(id)||id<1)throw new ForbiddenException('收款单不可访问');
    const row=await (em??this.db.manager).findOne(BusinessTransaction,{where:{id,tenantId:tenant},...(em?{lock:{mode:'pessimistic_write' as const}}:{})});
    const scope=scopeCommunityIds(access);
    if(!row||!['mis_property','mis_berth','access_card'].includes(row.serviceType)||(scope&&(!row.communityId||!scope.includes(row.communityId))))
      throw new NotFoundException('收款单不存在或不在当前范围');
    const page=String(row.serviceType)==='access_card'?'business':'fees';
    if(!access.isPlatformAdmin&&!access.pages[page]?.edit&&!(readOriginal&&access.pages.business?.view))throw new ForbiddenException('缺少本类收款的办理权限');
    return row;
  }
  private async accessSource(source:Source,tenant:number,access:ResolvedAccess){
    if(typeof source==='number')await this.transaction(source,tenant,access);
    else await this.fees.loadReceipt(tenant,receiptKey(source),access);
  }
  async defaults(id:number,user:AuthUser,access:ResolvedAccess){
    const tenant=invoiceTenant(user),row=await this.transaction(id,tenant,access);
    const charge=cashierCharge(row);
    const [house]=await this.db.query(`SELECT h.room_no,h.full_address,h.road_name,b.lane,b.building_no,u.unit_no,
      contact.owner_name,contact.owner_phone
      FROM houses h
      LEFT JOIN LATERAL (
        SELECT CASE WHEN count(*)=1 THEN min(person.name) END AS owner_name,
          CASE WHEN count(*)=1 THEN min(COALESCE(NULLIF(trim(person.phone),''),CASE WHEN jsonb_array_length(person.contact_phones)=1 THEN person.contact_phones->>0 END))
            FILTER (WHERE NOT person.phone_reverification_required) END AS owner_phone
        FROM users person
        WHERE person.tenant_id=h.tenant_id AND person.role='owner' AND person.status='active'
        AND ($3::int IS NULL OR person.id=$3) AND (person.house_id=h.id OR EXISTS
          (SELECT 1 FROM owner_property_links l WHERE l.tenant_id=h.tenant_id AND l.house_id=h.id AND l.owner_id=person.id))
      ) contact ON true
      JOIN buildings b ON b.id=h.building_id AND b.tenant_id=h.tenant_id LEFT JOIN units u ON u.id=h.unit_id AND u.tenant_id=h.tenant_id
      WHERE h.id=$1 AND h.tenant_id=$2`,[row.houseId,tenant,row.ownerId??null]);
    const room=house?[house.lane,house.building_no,house.unit_no,house.room_no].filter(Boolean).join('-'):'';
    const savedHouse=row.snapshot?.house as {address?:string;ownerName?:string}|undefined;
    const address=house?.full_address?.trim() || savedHouse?.address?.trim() ||
      (house?.road_name ? [house.road_name,house.lane&&house.lane+'弄',house.building_no&&house.building_no+'号',house.unit_no&&house.unit_no+'单元',house.room_no].filter(Boolean).join('') : room);
    const personTitle=naturalPersonTitle(address,house?.room_no||'',savedHouse?.ownerName||house?.owner_name||'');
    const order=await this.row(tenant,receiptKey(id));
    const [cached]=await this.db.query('SELECT default_draft FROM baiwang_cashier_previews WHERE tenant_id=$1 AND txn_id=$2',[tenant,id]);
    const ownerPhone=house?.owner_phone?.trim()||'';
    const phone=/^1[3-9]\d{9}$/.test(ownerPhone)&&(!savedHouse?.ownerName||savedHouse.ownerName.trim()===house?.owner_name?.trim())?ownerPhone:'';
    const prepared=cached?.default_draft??null;
    // 旧票面缓存把物业费整单折为一项，不能短暂展示给收银员。
    const lines=prepared?.invoice?.detailParam;
    const compatible=charge.project!=='物业费'||(Array.isArray(lines)&&lines.length===charge.items.length&&
      charge.items.every((item,i)=>lines[i]?.dw==='月'&&Number(lines[i].sl)===item.quantity&&
        Math.round(Number(lines[i].dj)*100)===item.unitPriceCents&&lines[i].spmc==='物业费'));
    return {phone,prepared:compatible&&(!charge.billedPeriod||prepared?.invoice?.bz===charge.note)?prepared:null,room,personTitle,billedPeriod:charge.billedPeriod,project:charge.project,note:charge.note,amountCents:row.amountCents,txnNo:row.txnNo,order:order?status(order):null};
  }
  async prepareAfterPayment(id:number,user:AuthUser,access:ResolvedAccess) {
    const tenant=invoiceTenant(user);
    if(!await this.client.enabled(tenant))return;
    try{
      const data=await this.defaults(id,user,access);
      if(data.order||data.prepared)return;
      if(!data.personTitle)throw Error('缺少自然人抬头');
      const buyer:InvoiceBuyer={kind:'person',name:data.personTitle};
      const draft=await this.preview(id,buyer,user,access);
      await this.db.query(`INSERT INTO baiwang_cashier_previews(tenant_id,txn_id,prepared_at,default_draft) VALUES($1,$2,now(),$3)
        ON CONFLICT(tenant_id,txn_id) DO UPDATE SET default_draft=EXCLUDED.default_draft`,[tenant,id,JSON.stringify(draft)]);
    }catch{
      await this.db.query(`INSERT INTO baiwang_cashier_previews(tenant_id,txn_id,failed_at) VALUES($1,$2,now())
        ON CONFLICT(tenant_id,txn_id) DO UPDATE SET failed_at=now() WHERE baiwang_cashier_previews.prepared_at IS NULL`,[tenant,id]);
    }
  }
  dispatchPreview(id:number,user:AuthUser,access:ResolvedAccess){
    void this.prepareAfterPayment(id,user,access).catch(()=>new Logger(BaiwangInvoiceService.name).error('原收款单预览准备未完成'));
  }
  async customers(id:number,keyword:string,user:AuthUser,access:ResolvedAccess){
    const tenant=invoiceTenant(user);
    await this.transaction(id,tenant,access);
    if(typeof keyword!=='string'||!keyword.trim()||keyword.length>100)return [];
    return this.client.customers(tenant,keyword.trim());
  }
  private async draft(source: Source, buyer: InvoiceBuyer, tenant: number, access: ResolvedAccess, seller: Seller, catalog:Record<string,TaxItem>, em?: EntityManager) {
    const receipt=receiptKey(source);
    if(typeof source==='number'){
      const row=await this.transaction(source,tenant,access,em),charge=cashierCharge(row);
      const invoice=buildOrdinaryInvoice(charge.items,{...buyer,note:buyer.note??charge.note},seller,catalog);
      const hash=createHash('sha256').update(JSON.stringify([tenant,receipt,row.txnNo,invoice])).digest('hex');
      return {invoice,hash};
    }
    const bills = await this.fees.loadReceipt(tenant,receipt,access,em);
    if (bills.some(b => b.status !== 'paid' || !b.paidAt || b.originalReceiptNo || b.reversalReceiptNo || b.invoiceNo))
      throw new ConflictException('收据含未实收、已红冲或已开票明细');
    const items = bills.map(b => ({feeCode:b.feeCode,unit:b.unit,quantity:b.quantity == null ? null : Number(b.quantity),
      unitPriceCents:b.unitPriceCents,amountCents:b.amountCents}));
    const invoice = buildOrdinaryInvoice(items,buyer,seller,catalog);
    const hash = createHash('sha256').update(JSON.stringify([tenant,receipt,bills.map(b=>b.id),invoice])).digest('hex');
    return {invoice,hash};
  }
  async products(id:number, term:string, user:AuthUser, access:ResolvedAccess) {
    const tenant=invoiceTenant(user);
    await this.transaction(id,tenant,access);
    await this.client.seller(tenant);
    return this.client.products(tenant,term);
  }

  private async verifiedCatalog(source:Source,buyer:InvoiceBuyer,tenant:number,access:ResolvedAccess,catalog:Record<string,TaxItem>) {
    if(typeof source!=='number')return catalog;
    const charge=cashierCharge(await this.transaction(source,tenant,access));
    const verified:Record<string,TaxItem>={};
    if (buyer.productId) {
      const current=resolveProduct(await this.client.products(tenant,buyer.productTerm??''),buyer);
      for(const line of charge.items)verified[line.feeCode]=current;
    } else {
      for(const line of charge.items){
        if(verified[line.feeCode])continue;
        const configured=catalog[line.feeCode];
        if(!configured?.spmc)throw new BadRequestException('该收费项目尚未绑定商品，请从百旺列表选择');
        verified[line.feeCode]=resolveProduct(await this.client.products(tenant,configured.spmc),{},configured);
      }
    }
    return verified;
  }

  async preview(receipt: Source,buyer: InvoiceBuyer,user: AuthUser,access: ResolvedAccess) {
    const tenant = invoiceTenant(user);
    await this.accessSource(receipt,tenant,access);
    const seller = await this.client.seller(tenant,undefined,true);
    const catalog=await this.verifiedCatalog(receipt,buyer,tenant,access,(await this.client.settings(tenant)).catalog);
    const draft=await this.draft(receipt,buyer,tenant,access,seller,catalog);
    if(typeof receipt==='number')await this.db.query(`INSERT INTO baiwang_cashier_previews(tenant_id,txn_id,prepared_at) VALUES($1,$2,now())
      ON CONFLICT(tenant_id,txn_id) DO UPDATE SET prepared_at=COALESCE(baiwang_cashier_previews.prepared_at,now()),failed_at=NULL
      WHERE baiwang_cashier_previews.prepared_at IS NULL`,[tenant,receipt]);
    // 票面哈希绑定完整提交数据，预览和预览缓存不暴露销方银行账号、电话。
    const {xsfZh,xsfYh,xsfDh,...invoice}=draft.invoice;
    return {hash:draft.hash,invoice};
  }
  private async row(tenant: number,receipt: string,em = this.db.manager): Promise<Order | undefined> {
    return (await em.query(`SELECT to_char(created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') created_day,confirm_code,confirm_data,(original_pdf IS NOT NULL) AS archived,submit_outcome,submit_reason,receipt_no,vendor_id,draft_hash,state,invoice_no,issue_day,amount_cents,buyer,buyer_tax_id,seller_tax_id FROM baiwang_invoice_orders WHERE tenant_id=$1 AND receipt_no=$2`,[tenant,receipt]))[0];
  }
  async confirm(source: Source,buyer: InvoiceBuyer,hash: string,user: AuthUser,access: ResolvedAccess) {
    const tenant = invoiceTenant(user);
    const receipt=receiptKey(source);
    await this.accessSource(source,tenant,access);
    const prior = await this.row(tenant,receipt);
    const existing = (row: Order) => {
      if (row.draft_hash !== hash) throw new ConflictException('本收据已有开票订单，请回查原订单');
      return status(row);
    };
    if (prior) return existing(prior);
    const settings=await this.client.settings(tenant);
    if (settings.issuingEnabled !== true) throw new ServiceUnavailableException('本租户未启用正式开具');
    const seller = await this.client.seller(tenant,undefined,true);
    // 百旺可能数秒后才返回取号结果。收银单只在本地复核和保存时加锁。
    // 并发请求可取得未使用的申请号，只有成功占用原单的一方可以提交开票。
    const catalog=await this.verifiedCatalog(source,buyer,tenant,access,settings.catalog);
    let cashierOrderId: string | undefined;
    if (typeof source === 'number') {
      const preview = await this.draft(source,buyer,tenant,access,seller,catalog);
      if (preview.hash !== hash) throw new ConflictException('预览或收费内容已变化，请重新核对');
      cashierOrderId = await this.client.orderId(tenant);
    }
    const reservation = await this.db.transaction(async em => {
      const draft = await this.draft(source,buyer,tenant,access,seller,catalog,em);
      if (hash !== draft.hash) throw new ConflictException('预览或收费内容已变化，请重新核对');
      const current = await this.row(tenant,receipt,em);
      if (current) return {previous:existing(current)};
      const id = cashierOrderId ?? await this.client.orderId(tenant);
      const doc = draft.invoice;
      await em.query(
        "INSERT INTO baiwang_invoice_orders (tenant_id,receipt_no,vendor_id,draft_hash,buyer,buyer_tax_id,seller_tax_id,amount_cents,state,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9)",
        [tenant,receipt,id,hash,doc.gmfMc,doc.gmfNsrsbh,doc.xsfNsrsbh,Math.round(Number(doc.jshj)*100),user.id]);
      return {id,invoice:doc};
    });
    if (reservation.previous) return reservation.previous;
    return this.sendReserved(tenant,receipt,reservation.id!,reservation.invoice!,[]);
  }
  async approve(source:Source,hash:string,code:number,user:AuthUser,access:ResolvedAccess){
    const {tenant,row}=await this.authorized(source,user,access);
    if(row.draft_hash!==hash)throw new ConflictException('票面已变更，请重新核对原单');
    if(!row.confirm_data||row.confirm_code!==code||row.invoice_no)return status(row);
    const {invoice,approved}=row.confirm_data;
    if(approved.includes(code)||![-4,-5,-100].includes(code))throw new ConflictException('请重新回查原单');
    const seller=await this.client.seller(tenant);
    if(seller.xsfNsrsbh!==invoice.xsfNsrsbh||seller.qyId!==invoice.qyId||seller.sksbh!==invoice.sksbh)
      throw new ConflictException('销方或设备已变化，请核对原单');
    const claimed=await this.db.transaction(async em=>{
      if(typeof source==='number'){
        const payment=await this.transaction(source,tenant,access,em);
        cashierCharge(payment);
        if(payment.amountCents!==Number(row.amount_cents))throw new ConflictException('原收款金额已变更');
      }
      // 同一提示只能消费一次。断线后只能按原申请号回查。
      const taken=await em.query(`WITH claim AS (
        UPDATE baiwang_invoice_orders SET confirm_code=NULL,confirm_data=NULL,state='pending',submit_outcome=NULL,
          submit_reason=NULL,submit_finished_at=NULL,submit_started_at=now(),next_check_at=now()+interval '45 seconds'
        WHERE tenant_id=$1 AND receipt_no=$2 AND draft_hash=$3 AND confirm_code=$4 AND invoice_no IS NULL
          AND state='review' AND submit_outcome='confirmation' RETURNING vendor_id)
        SELECT * FROM claim`,[tenant,row.receipt_no,hash,code]);
      return taken.length===1;
    });
    if(!claimed)return status((await this.row(tenant,row.receipt_no))!);
    return this.sendReserved(tenant,row.receipt_no,row.vendor_id,invoice,[...approved,code]);
  }
  private async sendReserved(tenant:number,receipt:string,id:string,invoice:ReturnType<typeof buildOrdinaryInvoice>,approved:number[]){
    if(!approved.length)await this.db.query("UPDATE baiwang_invoice_orders SET submit_started_at=now(),next_check_at=now()+interval '45 seconds' WHERE tenant_id=$1 AND receipt_no=$2",[tenant,receipt]);
    let outcome='unknown',reason:string|null=null,challenge:number|null=null;
    try {
      const response=await this.client.submit(tenant,id,invoice,approved);
      if(response.accepted)outcome='accepted';
      else {
        challenge=response.challenge??null;
        outcome=challenge?'confirmation':'not_accepted';
        reason=response.reason??null;
      }
    } catch { /* 发送结果未知，禁止自动重发 */ }
    await this.db.query(`UPDATE baiwang_invoice_orders SET state=$3, submit_outcome=$4, submit_reason=$5,
      confirm_code=$6,confirm_data=$7,submit_finished_at=now(),updated_at=now(),
      next_check_at=CASE WHEN $4::varchar IN ('accepted','unknown') THEN now()+interval '20 seconds' ELSE NULL END
      WHERE tenant_id=$1 AND receipt_no=$2 AND state='pending' AND invoice_no IS NULL`,
      [tenant,receipt,outcome==='accepted'?'accepted':'review',outcome,reason,challenge,challenge?JSON.stringify({invoice,approved}):null]);
    return status((await this.row(tenant,receipt))!);
  }
  private async authorized(source: Source,user: AuthUser,access: ResolvedAccess,readOriginal=false) {
    const tenant = invoiceTenant(user);
    const receipt=receiptKey(source);
    if(readOriginal&&typeof source==='number')await this.transaction(source,tenant,access,undefined,true);
    else await this.accessSource(source,tenant,access);
    const row = await this.row(tenant,receipt);
    if (!row) throw new NotFoundException('本收据暂无百旺开票订单');
    return {tenant,row};
  }
  private expected(row: Order, number: string, day: string) {
    return {number,day,buyer:row.buyer,buyerTaxId:row.buyer_tax_id,sellerTaxId:row.seller_tax_id,amountCents:Number(row.amount_cents)};
  }
  async reconcile(source: Source,user: AuthUser,access: ResolvedAccess) {
    const {tenant,row} = await this.authorized(source,user,access);
    return this.checkOrder(tenant,row);
  }
  private async checkOrder(tenant:number,row:Order){
    const receipt=row.receipt_no;
    if (row.state === 'issued'||row.confirm_code) return status(row);
    const result = await this.client.result(tenant,row.vendor_id,row.created_day,row.seller_tax_id);
    if (!result) return status(row);
    await this.client.record(tenant,this.expected(row,result.number,result.day));
    await this.db.transaction(async em=>{
      await em.query("UPDATE baiwang_invoice_orders SET state='issued',invoice_no=$3,issue_day=$4,confirm_data=NULL,confirm_code=NULL,next_check_at=NULL,updated_at=now() WHERE tenant_id=$1 AND receipt_no=$2 AND invoice_no IS NULL",
        [tenant,receipt,result.number,result.day]);
      if(receipt.startsWith('@cashier:'))await em.update(BusinessTransaction,{id:Number(receipt.slice(9)),tenantId:tenant},{invoiceStatus:'issued'});
    });
    return status((await this.row(tenant,receipt))!);
  }
  async localList(tenant:number,access:ResolvedAccess,from:string,to:string,page:number,size:number,number?:string,buyer?:string){
    const scope=scopeCommunityIds(access);
    const rows=await this.db.query(`SELECT t.id,t.txn_no AS "txnNo",t.service_type AS "serviceType",
      o.buyer,o.invoice_no AS number,o.issue_day AS day,o.amount_cents::int AS "amountCents",o.state,
      o.submit_outcome AS outcome,o.submit_reason AS reason,o.confirm_code AS challenge,
      to_char(o.created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS') AS "issuedAt",count(*) OVER() AS total
      FROM baiwang_invoice_orders o JOIN business_transactions t ON t.tenant_id=o.tenant_id AND o.receipt_no='@cashier:'||t.id
      WHERE o.tenant_id=$1 AND ($2::integer[] IS NULL OR t.community_id=ANY($2))
        AND o.created_at>=($3::date::timestamp AT TIME ZONE 'Asia/Shanghai')
        AND o.created_at<(($4::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')
        AND ($5='' OR o.invoice_no=$5) AND ($6='' OR position(lower($6) in lower(o.buyer))>0)
        AND ($9::boolean OR t.service_type IN ('mis_property','mis_berth'))
      ORDER BY o.created_at DESC,t.id DESC LIMIT $7 OFFSET $8`,
      [tenant,scope,from,to,number||'',buyer||'',size,(page-1)*size,!!(access.isPlatformAdmin||access.isTenantAdmin||access.pages.business?.view)]);
    return {rows,total:Number(rows[0]?.total||0)};
  }
  private timer?:ReturnType<typeof setInterval>;
  private checking=false;
  onModuleInit(){
    if(process.env.NODE_ENV==='production' && process.env.BAIWANG_RECONCILE_ENABLED!=='false'){
      this.timer=setInterval(()=>void this.pendingChecks(),15000);
      this.timer.unref();
    }
  }
  onModuleDestroy(){clearInterval(this.timer)}
  async pendingChecks(){
    if(this.checking)return;
    this.checking=true;
    try{
      const jobs=await this.db.query(`WITH due AS (
          SELECT tenant_id,receipt_no FROM baiwang_invoice_orders WHERE next_check_at<=now()
          AND created_at>now()-interval '24 hours' AND invoice_no IS NULL AND confirm_code IS NULL
          AND (submit_outcome IN ('accepted','unknown') OR state='pending')
          ORDER BY next_check_at LIMIT 4 FOR UPDATE SKIP LOCKED
        ), leased AS (UPDATE baiwang_invoice_orders b SET next_check_at=now()+
          CASE WHEN b.created_at>now()-interval '3 minutes' THEN interval '30 seconds' ELSE interval '5 minutes' END
          FROM due WHERE b.tenant_id=due.tenant_id AND b.receipt_no=due.receipt_no RETURNING b.tenant_id,b.receipt_no)
          SELECT * FROM leased`);
      for(const job of jobs){
        const row=await this.row(job.tenant_id,job.receipt_no);
        if(row)await this.checkOrder(job.tenant_id,row).catch(()=>new Logger('Baiwang').warn('原单自动回查未完成，将按原号重查'));
      }
    }catch{new Logger('Baiwang').error('读取待查开票订单失败')}
    finally{this.checking=false}
  }
  async pickup(id: number, user: AuthUser, access: ResolvedAccess) {
    const {tenant,row} = await this.authorized(id,user,access,true);
    if (row.state !== 'issued' || !row.invoice_no) throw new BadRequestException('发票尚未开具');
    if (!row.archived) {
      const pdf = await this.original(id,user,access);
      if (pdf.number !== row.invoice_no) throw new ConflictException('办理单关联发票已变化');
    }
    return {...issuePickup(tenant,id,row.invoice_no), number:row.invoice_no, buyer:row.buyer, amountCents:Number(row.amount_cents)};
  }

  async pickupPdf(token: unknown) {
    const claim = readPickup(token);
    if (!claim) return null;
    const [row] = await this.db.query(`SELECT original_pdf FROM baiwang_invoice_orders
      WHERE tenant_id=$1 AND receipt_no=$2 AND invoice_no=$3 AND state='issued' AND original_pdf IS NOT NULL`,
    [claim.tenant,receiptKey(claim.id),claim.number]);
    return row ? {number:claim.number,bytes:Buffer.from(row.original_pdf)} : null;
  }

  async printReceipt(id:number,body:{attempt:string;number:string;kind:string;state:string;job?:number},user:AuthUser,access:ResolvedAccess) {
    const {tenant,row}=await this.authorized(id,user,access,true);
    if(!row.archived||row.state!=='issued'||row.invoice_no!==body.number||body.state==='sent'&&!body.job)
      throw new BadRequestException('请核对原单、发票号码及打印作业号');
    // 只登记客户端收到的队列回执。断线重传不能覆盖成功回执，也不再次送印。
    const [receipt]=await this.db.query(`INSERT INTO invoice_print_receipts
      (tenant_id,txn_id,attempt,invoice_no,operator_id,kind,state,job,received_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7::varchar,$8,CASE WHEN $7::varchar='sent' THEN clock_timestamp() END)
      ON CONFLICT (tenant_id,txn_id,attempt) DO UPDATE SET
        state=CASE WHEN invoice_print_receipts.state='sent' OR excluded.state='sending'
                   THEN invoice_print_receipts.state ELSE excluded.state END,
        job=COALESCE(invoice_print_receipts.job,excluded.job),
        received_at=COALESCE(invoice_print_receipts.received_at,excluded.received_at)
      WHERE invoice_print_receipts.invoice_no=excluded.invoice_no AND invoice_print_receipts.operator_id=excluded.operator_id
        AND invoice_print_receipts.kind=excluded.kind
        AND (invoice_print_receipts.job IS NULL OR excluded.job IS NULL OR invoice_print_receipts.job=excluded.job)
      RETURNING state,job,received_at AS "receivedAt"`,
      [tenant,id,body.attempt,body.number,user.id,body.kind,body.state,body.state==='sent'?body.job:null]);
    if(!receipt)throw new ConflictException('打印回执与原作业不符');
    return receipt;
  }

  async original(receipt: Source,user: AuthUser,access: ResolvedAccess) {
    const {tenant,row} = await this.authorized(receipt,user,access,true);
    if (row.state !== 'issued' || !row.invoice_no || !row.issue_day) throw new BadRequestException('请先回查已开具的发票号码');
    const expected = this.expected(row,row.invoice_no,row.issue_day);
    const key=receiptKey(receipt);
    const [cached]=await this.db.query('SELECT original_pdf FROM baiwang_invoice_orders WHERE tenant_id=$1 AND receipt_no=$2 AND invoice_no=$3',[tenant,key,expected.number]);
    if(cached?.original_pdf)return {number:expected.number,bytes:Buffer.from(cached.original_pdf)};
    const record=await this.client.record(tenant,expected);
    if(!record.pdf&&!record.gspdfdz)throw new ServiceUnavailableException('已出票，百旺正在生成原票文件，请稍后再查');
    const raw=await fetchOriginal(record.pdf||record.gspdfdz,expected);
    const [saved]=await this.db.query(`WITH saved AS (UPDATE baiwang_invoice_orders SET original_pdf=COALESCE(original_pdf,$4)
      WHERE tenant_id=$1 AND receipt_no=$2 AND invoice_no=$3 RETURNING original_pdf) SELECT original_pdf FROM saved`,[tenant,key,expected.number,raw]);
    if(!saved?.original_pdf)throw new ConflictException('办理单关联发票已变化');
    return {number:expected.number,bytes:Buffer.from(saved.original_pdf)};
  }
}
