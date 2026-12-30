import { BadRequestException, ConflictException } from '@nestjs/common';

export interface InvoiceBuyer {
  productId?: string;
  productTerm?: string;
  address?: string;
  telephone?: string;
  bank?: string;
  account?: string;
  note?: string;
  kind: 'person' | 'company';
  name: string;
  taxId?: string;
  phone?: string;
  email?: string;
}
export interface Seller {
  xsfDz?: string;
  xsfDh?: string;
  xsfYh?: string;
  xsfZh?: string;
  tbkp?: number;
  zdsh?: number;
  xsfMc: string;
  xsfNsrsbh: string;
  sksbh: string;
  qyId: string;
}
export interface InvoiceItem {
  feeCode: string;
  quantity: number | null;
  unitPriceCents: number | null;
  unit: string | null;
  amountCents: number;
}
export interface TaxItem {
  id?: string;
  spmc: string;
  spmcJc: string;
  spbm: string;
  rateBps: number;
}
export interface ExpectedInvoice {
  number: string;
  day: string;
  sellerTaxId: string;
  buyer: string;
  buyerTaxId: string;
  amountCents: number;
}
const money = (cents: number) => (cents / 100).toFixed(2);

export function buildOrdinaryInvoice(items: InvoiceItem[], buyer: InvoiceBuyer, seller: Seller, catalog: Record<string, TaxItem>) {
  if(!seller.xsfDz?.trim())throw new BadRequestException('未读取到百旺销售方地址，请核对企业开票资料后重新预览，尚未提交开票');
  const name = buyer.name?.trim(), taxId = (buyer.taxId ?? '').trim().toUpperCase();
  const email = (buyer.email ?? '').trim(), phone = (buyer.phone ?? '').trim();
  if (!name || name.length > 100 || !['person','company'].includes(buyer.kind)) throw new BadRequestException('请核对购买方抬头');
  if (buyer.kind === 'person' && (name.length < 2 || name.length > 96)) throw new BadRequestException('自然人抬头须为 2 至 96 个字符');
  if (buyer.kind === 'company' ? !/^(?:[0-9A-Z]{15}|[0-9A-Z]{17,18}|[0-9A-Z]{20})$/.test(taxId) : !!taxId)
    throw new BadRequestException('请核对购买方税号与抬头类型');
  const emails = email ? email.split(';') : [];
  if (email.length > 85 || emails.length > 4 || emails.some(value => !/^[^\s@;]+@[^\s@;]+\.[^\s@;]+$/.test(value))) throw new BadRequestException('请核对发票推送邮箱');
  if (phone && !/^1\d{10}$/.test(phone)) throw new BadRequestException('请核对发票推送手机号');
  if (!items.length) throw new BadRequestException('收据缺少收费明细');
  let net = 0, gross = 0;
  const detailParam = items.map((line, serialNumber) => {
    const item = Object.hasOwn(catalog, line.feeCode) ? catalog[line.feeCode] : null;
    if (!item?.spmc || !item.spmcJc || !/^\d{19}$/.test(item.spbm) ||
        !Number.isInteger(item.rateBps) || item.rateBps <= 0 || item.rateBps > 10000)
      throw new BadRequestException('收费项目尚未配置可用的百旺普通应税商品');
    if (!Number.isSafeInteger(line.amountCents * 10000) || line.amountCents <= 0) throw new BadRequestException('收费明细金额异常');
    const qty = line.quantity ?? 1, price = line.unitPriceCents ?? (qty === 1 ? line.amountCents : null);
    if (!Number.isFinite(qty) || qty <= 0 || price === null || !Number.isSafeInteger(price) || price <= 0 ||
        Math.round(qty * price) !== line.amountCents) throw new BadRequestException('数量、含税单价与实际收款金额不一致');
    const taxCents = Math.round(line.amountCents * item.rateBps / (10000 + item.rateBps));
    const netCents = line.amountCents - taxCents;
    gross += line.amountCents;
    net += netCents;
    // 保留百旺核验过的分类前缀、税编和税率，仅统一原物业管理费商品的票面名称。
    const property=line.feeCode==='01' && ['物业费','物业管理费'].includes(item.spmc);
    const spmc=property?'物业费':item.spmc;
    const spmcJc=property?item.spmcJc.replace(/物业管理费$/,'物业费'):item.spmcJc;
    return { serialNumber, spmc, spmcJc, spbm:item.spbm, dw:line.unit ?? '',
      sl:String(qty), dj:money(price), je:money(line.amountCents), se:money(line.amountCents-netCents),
      slv:String(item.rateBps / 10000), hsbz:1, fphxz:0 };
  });
  return { ...(seller.xsfDh&&{xsfDh:seller.xsfDh}),
    ...(seller.xsfYh&&seller.xsfZh&&{xsfYh:seller.xsfYh,xsfZh:seller.xsfZh}),
    xsfDz:seller.xsfDz.trim(), xsfMc:seller.xsfMc, xsfNsrsbh:seller.xsfNsrsbh, qyId:seller.qyId, sksbh:seller.sksbh,
    fplxdm:'02', sfwzzfp:'N', zsfs:0, gmfzrrbs:buyer.kind === 'person' ? 'Y' : 'N',
    gmfMc:name, gmfNsrsbh:taxId, gmfEmail:email, gmfMobile:phone, hjje:money(net), hjse:money(gross-net),
    ...(buyer.address?.trim() ? {gmfDz:buyer.address.trim()} : {}),
    ...(buyer.telephone?.trim() ? {gmfDh:buyer.telephone.trim()} : {}),
    ...(buyer.bank?.trim() ? {gmfYh:buyer.bank.trim()} : {}),
    ...(buyer.account?.trim() ? {gmfZh:buyer.account.trim()} : {}),
    ...(buyer.note?.trim() ? {bz:buyer.note.trim()} : {}),
    jshj:money(gross), detailParam };
}
export function verifyInvoiceRecord(rows: Record<string, any>[], expected: ExpectedInvoice) {
  // 百旺在自然人购方名后可附加“（个人）”。
  const matches = rows.filter(row => (row.qdfphm || row.fpHm) === expected.number &&
    String(row.kprq).slice(0,10) === expected.day && row.xsfNsrsbh === expected.sellerTaxId &&
    (row.gmfMc === expected.buyer || (!expected.buyerTaxId && row.gmfMc === expected.buyer + '（个人）')) &&
    (row.gmfNsrsbh || '') === expected.buyerTaxId &&
    /^\d+(\.\d{1,2})?$/.test(String(row.jshj)) && Math.round(Number(row.jshj) * 100) === expected.amountCents);
  if (matches.length !== 1) throw new ConflictException('百旺回执与收费单未唯一匹配，请核对订单');
  return matches[0];
}
