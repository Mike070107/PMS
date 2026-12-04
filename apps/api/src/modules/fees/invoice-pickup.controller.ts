import { Body, Controller, Get, Header, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { createHash } from 'node:crypto';
import { BaiwangInvoiceService } from './baiwang-invoice.service';

const setup = `const token=location.hash.slice(1);
if (/^[0-9A-Za-z_.-]{1,100}$/.test(token)) {
  document.querySelector('[name=token]').value=token;
  document.querySelector('button').disabled=false;
} else {document.querySelector('p').textContent='请重新扫描收费窗口展示的发票二维码。';}`;
const policy = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; style-src 'unsafe-inline'; script-src 'sha256-" +
  createHash('sha256').update(setup).digest('base64') + "'";
function page(content: string) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>领取电子发票</title><style>*{box-sizing:border-box}body{margin:0;padding:12vh 18px;background:#f0f6f5;color:#193e40;font:16px/1.7 system-ui,sans-serif}
  main{max-width:420px;margin:auto;background:white;border-top:4px solid #117d78;padding:28px;border-radius:10px}h1{margin:0;font-size:24px}p{color:#52686a}
  button{width:100%;padding:13px;border:0;border-radius:6px;background:#0f766e;color:white;font:inherit;font-weight:600}button:disabled{opacity:.5}</style>
  <main>${content}</main></html>`;
}

@Controller('fees/baiwang/pickup')
export class InvoicePickupController {
  constructor(private readonly invoices: BaiwangInvoiceService) {}

  @Get() @Header('Cache-Control','no-store') @Header('Referrer-Policy','no-referrer')
  @Header('Content-Security-Policy',policy) @Header('X-Robots-Tag','noindex, nofollow')
  landing() {
    return page(`<h1>领取电子发票</h1><p>点击下方按钮下载本次缴费的发票原件（PDF）。</p>
    <form method="post" action="./pickup/pdf"><input name="token" type="hidden"><button disabled>下载原票 PDF</button></form><script>${setup}</script>`);
  }

  @Post('pdf')
  async download(@Body('token') token: unknown, @Res() res: Response) {
    res.set({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Content-Security-Policy':policy});
    const pdf = await this.invoices.pickupPdf(token);
    if (!pdf) return res.status(404).type('html').send(page('<h1>领取码已失效</h1><p>请联系收费人员，从办理记录重新展码后扫码领取。</p>'));
    return res.status(200).attachment(pdf.number + '.pdf').type('application/pdf').send(pdf.bytes);
  }
}
