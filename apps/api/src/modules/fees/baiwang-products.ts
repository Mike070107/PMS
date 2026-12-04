import { BadGatewayException, BadRequestException, ConflictException } from '@nestjs/common';
import type { TaxItem } from './baiwang-invoice';

export interface ProductChoice { productId?: string; productTerm?: string }
export type ListedProduct = TaxItem & { id: string };

export function catalogRows(raw: unknown): ListedProduct[] {
  if (!Array.isArray(raw)) throw new BadGatewayException('百旺商品列表未返回，请检查后台连接');
  const products: ListedProduct[] = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const id = String(row.id ?? ''), rate = String(row.slv ?? '');
    if (!/^[\w-]{1,80}$/.test(id) || (typeof row.id === 'number' && !Number.isSafeInteger(row.id))) continue;
    if (typeof row.spmc !== 'string' || !row.spmc.trim() || row.spmc.length>100 ||
        typeof row.spmcJc !== 'string' || !row.spmcJc.trim() || row.spmcJc.length>100 ||
        typeof row.spbm !== 'string' || !/^\d{19}$/.test(row.spbm) || rate.length>16 || !/^(?:0?\.\d{1,4}0*|1(?:\.0+)?)$/.test(rate)) continue;
    const rateBps = Math.round(Number(rate)*10000);
    if (rateBps<=0 || rateBps>10000 || !['','0','否','N','false'].includes(String(row.yhzcbs??'')) ||
        ['1','2','3'].includes(String(row.lslbs??''))) continue;
    products.push({id,spmc:row.spmc.trim(),spmcJc:row.spmcJc.trim(),spbm:row.spbm,rateBps});
  }
  return products;
}

export function resolveProduct(rows: ListedProduct[], choice: ProductChoice, configured?: TaxItem) {
  const matches = choice.productId ? rows.filter(row=>row.id===choice.productId) :
    rows.filter(row=>configured && (!configured.id || configured.id===row.id) && row.spmc===configured.spmc &&
      row.spmcJc===configured.spmcJc && row.spbm===configured.spbm && row.rateBps===configured.rateBps);
  if (matches.length!==1) throw new ConflictException('百旺商品不存在、已变更或有重名，请从商品列表重新选择');
  return matches[0];
}

export function productTerm(term: unknown) {
  if (typeof term!=='string' || term.length>100) throw new BadRequestException('商品搜索词过长或格式无效');
  return term.trim();
}

export function naturalPersonTitle(address: string, room: string, name: string) {
  const parts=[address.trim()];
  if(room.trim() && !address.trim().replace(/室$/,'').endsWith(room.trim().replace(/室$/,''))) parts.push(room.trim());
  parts.push(name.trim());
  return parts.filter(Boolean).join(' ');
}
