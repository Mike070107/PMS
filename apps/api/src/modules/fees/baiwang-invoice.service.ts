import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { AuthUser } from '../../common/current-user.decorator';
import { ResolvedAccess } from '../access/access.service';
import { FeesService } from './fees.service';
import { BaiwangClient } from './baiwang-client';
import { buildOrdinaryInvoice, InvoiceBuyer, Seller } from './baiwang-invoice';
import { fetchOriginal } from './baiwang-original';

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

  private async draft(receipt: string, buyer: InvoiceBuyer, tenant: number, access: ResolvedAccess, seller: Seller, em?: EntityManager) {
    const bills = await this.fees.loadReceipt(tenant,receipt,access,em);
    if (bills.some(b => b.status !== 'paid' || !b.paidAt || b.originalReceiptNo || b.reversalReceiptNo || b.invoiceNo))
      throw new ConflictException('收据含未实收、已红冲或已开票明细');
    const items = bills.map(b => ({feeCode:b.feeCode,unit:b.unit,quantity:b.quantity == null ? null : Number(b.quantity),
      unitPriceCents:b.unitPriceCents,amountCents:b.amountCents}));
    const invoice = buildOrdinaryInvoice(items,buyer,seller,this.client.settings(tenant).catalog);
    const hash = createHash('sha256').update(JSON.stringify([tenant,receipt,bills.map(b=>b.id),invoice])).digest('hex');
    return {invoice,hash};
  }
  async preview(receipt: string,buyer: InvoiceBuyer,user: AuthUser,access: ResolvedAccess) {
    const tenant = invoiceTenant(user);
    await this.fees.loadReceipt(tenant,receipt,access);
    const seller = await this.client.seller(tenant);
    return this.draft(receipt,buyer,tenant,access,seller);
  }
  private async row(tenant: number,receipt: string,em = this.db.manager): Promise<Order | undefined> {
    return (await em.query('SELECT * FROM baiwang_invoice_orders WHERE tenant_id=$1 AND receipt_no=$2',[tenant,receipt]))[0];
  }
  async confirm(receipt: string,buyer: InvoiceBuyer,hash: string,user: AuthUser,access: ResolvedAccess) {
    const tenant = invoiceTenant(user);
    await this.fees.loadReceipt(tenant,receipt,access);
    const prior = await this.row(tenant,receipt);
    const existing = (row: Order) => {
      if (row.draft_hash !== hash) throw new ConflictException('本收据已有开票订单，请回查原订单');
      return status(row);
    };
    if (prior) return existing(prior);
    if (this.client.settings(tenant).issuingEnabled !== true) throw new ServiceUnavailableException('本租户未启用正式开具');
    const seller = await this.client.seller(tenant);
    const reservation = await this.db.transaction(async em => {
      const draft = await this.draft(receipt,buyer,tenant,access,seller,em);
      if (hash !== draft.hash) throw new ConflictException('预览或收费内容已变化，请重新核对');
      const current = await this.row(tenant,receipt,em);
      if (current) return {previous:existing(current)};
      const id = await this.client.orderId(tenant);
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
  private async authorized(receipt: string,user: AuthUser,access: ResolvedAccess) {
    const tenant = invoiceTenant(user);
    await this.fees.loadReceipt(tenant,receipt,access);
    const row = await this.row(tenant,receipt);
    if (!row) throw new NotFoundException('本收据暂无百旺开票订单');
    return {tenant,row};
  }
  private expected(row: Order, number: string, day: string) {
    return {number,day,buyer:row.buyer,buyerTaxId:row.buyer_tax_id,sellerTaxId:row.seller_tax_id,amountCents:Number(row.amount_cents)};
  }
  async reconcile(receipt: string,user: AuthUser,access: ResolvedAccess) {
    const {tenant,row} = await this.authorized(receipt,user,access);
    if (row.state === 'issued') return status(row);
    const result = await this.client.result(tenant,row.vendor_id);
    if (!result) return status(row);
    await this.client.record(tenant,this.expected(row,result.number,result.day));
    await this.db.query("UPDATE baiwang_invoice_orders SET state='issued',invoice_no=$3,issue_day=$4,updated_at=now() WHERE tenant_id=$1 AND receipt_no=$2 AND invoice_no IS NULL",
      [tenant,receipt,result.number,result.day]);
    return status((await this.row(tenant,receipt))!);
  }
  async original(receipt: string,user: AuthUser,access: ResolvedAccess) {
    const {tenant,row} = await this.authorized(receipt,user,access);
    if (row.state !== 'issued' || !row.invoice_no || !row.issue_day) throw new BadRequestException('请先回查已开具的发票号码');
    const expected = this.expected(row,row.invoice_no,row.issue_day);
    const record = await this.client.record(tenant,expected);
    return {number:expected.number, bytes:await fetchOriginal(record.pdf || record.gspdfdz,expected)};
  }
}
