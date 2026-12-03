import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { AuthUser } from '../../common/current-user.decorator';
import { ResolvedAccess } from '../access/access.service';
import { FeesService } from './fees.service';
import { BaiwangClient } from './baiwang-client';
import { buildOrdinaryInvoice, InvoiceBuyer, Seller } from './baiwang-invoice';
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
  receipt_no: string; vendor_id: string; draft_hash: string; state: string; invoice_no: string | null;
  issue_day: string | null; amount_cents: string; buyer: string; buyer_tax_id: string; seller_tax_id: string;
}
function status(row: Order) {
  return {receiptNo:row.receipt_no,hash:row.draft_hash,state:row.state,number:row.invoice_no,day:row.issue_day,amountCents:Number(row.amount_cents)};
}
@Injectable()
export class BaiwangInvoiceService {
  constructor(private readonly fees: FeesService, private readonly client: BaiwangClient, private readonly db: DataSource) {}

  private async transaction(id:number,tenant:number,access:ResolvedAccess,em?:EntityManager){
    if(!access||!Number.isSafeInteger(id)||id<1)throw new ForbiddenException('收款单不可访问');
    const row=await (em??this.db.manager).findOne(BusinessTransaction,{where:{id,tenantId:tenant},...(em?{lock:{mode:'pessimistic_write' as const}}:{})});
    const scope=scopeCommunityIds(access);
    if(!row||!['mis_property','mis_berth','access_card'].includes(row.serviceType)||(scope&&(!row.communityId||!scope.includes(row.communityId))))
      throw new NotFoundException('收款单不存在或不在当前范围');
    const page=String(row.serviceType)==='access_card'?'business':'fees';
    if(!access.isPlatformAdmin&&!access.pages[page]?.edit)throw new ForbiddenException('缺少本类收款的办理权限');
    return row;
  }
  private async accessSource(source:Source,tenant:number,access:ResolvedAccess){
    if(typeof source==='number')await this.transaction(source,tenant,access);
    else await this.fees.loadReceipt(tenant,receiptKey(source),access);
  }
  async defaults(id:number,user:AuthUser,access:ResolvedAccess){
    const tenant=invoiceTenant(user),row=await this.transaction(id,tenant,access);
    const charge=cashierCharge(row);
    const [house]=await this.db.query(`SELECT h.room_no,b.lane,b.building_no,u.unit_no FROM houses h
      JOIN buildings b ON b.id=h.building_id AND b.tenant_id=h.tenant_id LEFT JOIN units u ON u.id=h.unit_id AND u.tenant_id=h.tenant_id
      WHERE h.id=$1 AND h.tenant_id=$2`,[row.houseId,tenant]);
    const room=house?[house.lane,house.building_no,house.unit_no,house.room_no].filter(Boolean).join('-'):'';
    const order=await this.row(tenant,receiptKey(id));
    return {room,project:charge.project,note:charge.note,amountCents:row.amountCents,txnNo:row.txnNo,order:order?status(order):null};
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
      if(charge.items.some(i=>catalog[i.feeCode]?.spmc!==charge.project))throw new BadRequestException('请核对百旺商品映射：'+charge.project);
      const invoice=buildOrdinaryInvoice(charge.items,{...buyer,note:charge.note},seller,catalog);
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
  async preview(receipt: Source,buyer: InvoiceBuyer,user: AuthUser,access: ResolvedAccess) {
    const tenant = invoiceTenant(user);
    await this.accessSource(receipt,tenant,access);
    const seller = await this.client.seller(tenant);
    return this.draft(receipt,buyer,tenant,access,seller,(await this.client.settings(tenant)).catalog);
  }
  private async row(tenant: number,receipt: string,em = this.db.manager): Promise<Order | undefined> {
    return (await em.query('SELECT * FROM baiwang_invoice_orders WHERE tenant_id=$1 AND receipt_no=$2',[tenant,receipt]))[0];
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
    const seller = await this.client.seller(tenant);
    // 百旺可能数秒后才返回取号结果。收银单只在本地复核和保存时加锁。
    // 并发请求可取得未使用的申请号，只有成功占用原单的一方可以提交开票。
    let cashierOrderId: string | undefined;
    if (typeof source === 'number') {
      const preview = await this.draft(source,buyer,tenant,access,seller,settings.catalog);
      if (preview.hash !== hash) throw new ConflictException('预览或收费内容已变化，请重新核对');
      cashierOrderId = await this.client.orderId(tenant);
    }
    const reservation = await this.db.transaction(async em => {
      const draft = await this.draft(source,buyer,tenant,access,seller,settings.catalog,em);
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
    // 提交前已持久化订单号。断线、进程退出或用户双击都只允许回查这张订单。
    let state = 'review';
    try {
      if (await this.client.submit(tenant,reservation.id!,reservation.invoice!)) state = 'accepted';
    } catch { /* 上游可能已经受理。 */ }
    await this.db.query("UPDATE baiwang_invoice_orders SET state=$3, updated_at=now() WHERE tenant_id=$1 AND receipt_no=$2 AND state='pending'",[tenant,receipt,state]);
    return status((await this.row(tenant,receipt))!);
  }
  private async authorized(source: Source,user: AuthUser,access: ResolvedAccess) {
    const tenant = invoiceTenant(user);
    const receipt=receiptKey(source);
    await this.accessSource(source,tenant,access);
    const row = await this.row(tenant,receipt);
    if (!row) throw new NotFoundException('本收据暂无百旺开票订单');
    return {tenant,row};
  }
  private expected(row: Order, number: string, day: string) {
    return {number,day,buyer:row.buyer,buyerTaxId:row.buyer_tax_id,sellerTaxId:row.seller_tax_id,amountCents:Number(row.amount_cents)};
  }
  async reconcile(source: Source,user: AuthUser,access: ResolvedAccess) {
    const receipt=receiptKey(source);
    const {tenant,row} = await this.authorized(source,user,access);
    if (row.state === 'issued') return status(row);
    const result = await this.client.result(tenant,row.vendor_id);
    if (!result) return status(row);
    await this.client.record(tenant,this.expected(row,result.number,result.day));
    await this.db.transaction(async em=>{
      await em.query("UPDATE baiwang_invoice_orders SET state='issued',invoice_no=$3,issue_day=$4,updated_at=now() WHERE tenant_id=$1 AND receipt_no=$2 AND invoice_no IS NULL",
        [tenant,receipt,result.number,result.day]);
      if(typeof source==='number')await em.update(BusinessTransaction,{id:source,tenantId:tenant},{invoiceStatus:'issued'});
    });
    return status((await this.row(tenant,receipt))!);
  }
  async original(receipt: Source,user: AuthUser,access: ResolvedAccess) {
    const {tenant,row} = await this.authorized(receipt,user,access);
    if (row.state !== 'issued' || !row.invoice_no || !row.issue_day) throw new BadRequestException('请先回查已开具的发票号码');
    const expected = this.expected(row,row.invoice_no,row.issue_day);
    const record = await this.client.record(tenant,expected);
    return {number:expected.number, bytes:await fetchOriginal(record.pdf || record.gspdfdz,expected)};
  }
}
