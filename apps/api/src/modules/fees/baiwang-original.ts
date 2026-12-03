import { BadGatewayException } from '@nestjs/common';
import { PDFParse } from 'pdf-parse';
import type { ExpectedInvoice } from './baiwang-invoice';

const limit = 12 * 1024 * 1024;
const allowed = new Set(['xz.bwfapiao.com','dppt.shanghai.chinatax.gov.cn','yun.baiwangjs.com']);
const invalid = () => new BadGatewayException('百旺原票内容或下载地址未通过核对');
export function originalUrl(input: string, base?: URL) {
  let url: URL;
  try { url = new URL(input,base); } catch { throw invalid(); }
  if (!['https:','http:'].includes(url.protocol) || !allowed.has(url.hostname) || url.username || url.password) throw invalid();
  if (url.port && !(url.protocol === 'https:' && url.hostname === 'dppt.shanghai.chinatax.gov.cn' &&
      url.port === '8443' && url.pathname.endsWith('/exportDzfpwjEwm'))) throw invalid();
  url.protocol = 'https:';
  return url;
}
export async function checkPdf(bytes: Buffer, expected: ExpectedInvoice) {
  if (!bytes.subarray(0,5).equals(Buffer.from('%PDF-')) || bytes.length > limit) throw invalid();
  const parser = new PDFParse({data:new Uint8Array(bytes)});
  try {
    const text = await parser.getText();
    const flat = text.text.replace(/\s+/g,'');
    // 百旺 PDF 的栏名与栏值分属两个文本层；合计值一行并列大写金额和小写金额。
    const totals = [...text.text.matchAll(/^[ \t]*[零壹贰叁肆伍陆柒捌玖拾佰仟万亿圆元角分整正]+[ \t]+[¥￥][ \t]*([\d,]+\.\d{2})[ \t]*$/gm)];
    if (text.total < 1 || text.total > 50 || !flat.includes('价税合计') || !flat.includes('小写') ||
        !new RegExp('(?<!\\d)' + expected.number + '(?!\\d)').test(text.text) ||
        !flat.includes(expected.sellerTaxId) || !flat.includes(expected.buyer.replace(/\s+/g,'')) ||
        (expected.buyerTaxId && !flat.includes(expected.buyerTaxId)) || totals.length !== 1 ||
        Math.round(Number(totals[0][1].replace(/,/g,'')) * 100) !== expected.amountCents) throw invalid();
  } finally { await parser.destroy(); }
}
export async function fetchOriginal(link: string, expected: ExpectedInvoice) {
  let url = originalUrl(link);
  const signal = AbortSignal.timeout(20000);
  for (let hop = 0; hop < 5; hop++) {
    const r = await fetch(url,{redirect:'manual',signal});
    const redirect = r.headers.get('location');
    if ([301,302,303,307,308].includes(r.status) && redirect) {
      await r.body?.cancel();
      url = originalUrl(redirect,url);
      continue;
    }
    if (!r.ok || !r.body || Number(r.headers.get('content-length')) > limit) {
      await r.body?.cancel();
      throw invalid();
    }
    const reader = r.body.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) { await reader.cancel(); throw invalid(); }
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks);
    await checkPdf(bytes,expected);
    return bytes;
  }
  throw invalid();
}

/** 打印视图只排版已经核对过的原票，每一页都保留完整票面。 */
export async function invoicePrintHtml(bytes: Buffer) {
  const parser = new PDFParse({data:new Uint8Array(bytes)});
  try {
    const {total} = await parser.getInfo();
    if (total < 1 || total > 50) throw invalid();
    const sheets: string[] = [];
    for (let page = 1; page <= total; page++) {
      const result = await parser.getScreenshot({partial:[page],desiredWidth:1852,imageBuffer:false,imageDataUrl:true});
      const image = result.pages[0]?.dataUrl;
      if (!image?.startsWith('data:image/png;base64,')) throw invalid();
      sheets.push('<section><img alt="发票第'+page+'页" src="'+image+'"></section>');
    }
    return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>发票打印</title><style>'+
      '@page{size:A4 portrait;margin:0}*{box-sizing:border-box}body{margin:0;background:#eee}'+
      'section{width:210mm;height:297mm;margin:0 auto;background:white;padding:5mm 7mm 0;break-after:page}'+
      'section:last-child{break-after:auto}img{display:block;width:100%;height:139.5mm;object-fit:contain;filter:grayscale(1)}'+
      '@media print{body{background:white}section{margin:0}}'+'</style><body>'+sheets.join('')+'</body></html>';
  } finally { await parser.destroy(); }
}
