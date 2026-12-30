import { BadRequestException } from '@nestjs/common';
import { normalize, Payment, Source } from './hmpay';

const root = 'https://hmpay.sandpay.com.cn/merchant/';
const fmt = (t: number) => new Date(t + 28800000).toISOString().slice(0, 19).replace('T', ' ');
export class LoginExpired extends Error {}
export class MerchantClient {
  constructor(readonly jar = new Map<string, string>()) {}
  private async call(path: string, body?: string, json = false) {
    const headers: Record<string, string> = {
      Referer: root + (json ? 'merchant/trade/getPaymentList' : 'login'),
      Cookie: [...this.jar].map(([k, v]) => k + '=' + v).join('; '),
    };
    if (body !== undefined)
      Object.assign(headers, {
        // 与商户后台 jQuery dataType=json 一致。默认 */* 时登录接口会返回 XML。
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: new URL(root).origin,
        'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded; charset=UTF-8',
      });
    const r = await fetch(root + path, {
      method: body === undefined ? 'GET' : 'POST',
      body,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    });
    if ((r.status >= 300 && r.status < 400) || r.status === 401) throw new LoginExpired();
    if (!r.ok) throw Error('商户平台请求失败');
    for (const raw of r.headers.getSetCookie()) {
      const pair = raw.split(';')[0],
        i = pair.indexOf('=');
      if (i < 1) continue;
      const k = pair.slice(0, i),
        v = pair.slice(i + 1);
      if (!v || /;\s*max-age=0(?:;|$)/i.test(raw)) this.jar.delete(k);
      else this.jar.set(k, v);
    }
    return r;
  }
  async challenge() {
    await (await this.call('login')).text();
    const script = await (await this.call('common/js/util/Sm2PwdCrypto.js')).text();
    const publicKey = script.match(/PUBLIC_KEY\s*=\s*['"](04[a-f0-9]{128})['"]/i)?.[1];
    const r = await this.call('randomCode.jpg?' + Date.now());
    const type = r.headers.get('content-type')?.split(';')[0];
    if (!publicKey || !type || !/^image\/(jpeg|png|gif)$/.test(type) || !this.jar.size)
      throw Error('登录页不可用');
    return {
      publicKey,
      image: 'data:' + type + ';base64,' + Buffer.from(await r.arrayBuffer()).toString('base64'),
    };
  }
  async form(path: 'doLogin' | 'sendSMS', params: Record<string, string>) {
    return (await this.call(path, new URLSearchParams(params).toString())).json() as Promise<any>;
  }
  async enter(noid: string) {
    await (await this.call('index?noid=' + encodeURIComponent(noid))).text();
  }
  async query(now: number, span = 300000, offset = 0, daily = false) {
    const body = new URLSearchParams({
      sEcho: '1',
      iColumns: '17',
      sColumns: ','.repeat(16),
      iDisplayStart: String(offset),
      iDisplayLength: '10',
      beginDate: fmt(now - span),
      endDate: fmt(daily ? now : now + 1000),
      beginTime: '',
      endTime: '',
      merchantOrderNo: '',
      bankTrxNo: '',
      trxType: '',
      status: '',
      refundFundFrom: '',
      payWayName: 'ALIPAY,WEIXIN',
      bankOrderNo: '',
      storeNo: '',
      storeName: '',
      termNo: '',
      timeDimension: 'PAY_SUCCESS',
    });
    'merchantOrderNo bankOrderNo function payTypeNameDesc payWayNameDesc trxTypeDesc function function function function createTimeDesc paySuccessTimeDesc function function function function '
      .split(' ')
      .forEach((v, i) => body.set('mDataProp_' + i, v));
    const r = await this.call(
      'merchant/trade/ajaxPaymentList',
      JSON.stringify(Array.from(body, ([name, value]) => ({ name, value }))),
      true,
    );
    const text = await r.text();
    if (
      /id=["']passwordInput["']|\/merchant\/login\b/i.test(text.slice(0, 32000)) &&
      text.trimStart().startsWith('<')
    )
      throw new LoginExpired();
    const data = JSON.parse(text);
    if (!Array.isArray(data?.aaData)) {
      if (String(data?.code) === '401' || /请重新登录|登录超时|登录失效|未登录/.test(String(data?.msg)))
        throw new LoginExpired();
      throw new Error('河马付流水响应暂不可用');
    }
    return { list: data.aaData as any[], total: Number(data.iTotalDisplayRecords) };
  }
  async verify(c: Source) {
    const { list } = await this.query(Date.now(), 7 * 86400000);
    const row = list.find(
      (r) =>
        r?.merchantNo === c.merchant &&
        r.branchStoreNo === c.store &&
        r.termNo === c.terminal &&
        r.status === 'SUCCESS' &&
        Number.isSafeInteger(r.paySuccessTime) &&
        r.paySuccessTime >= Date.now() - 7 * 86400000 &&
        r.paySuccessTime <= Date.now(),
    );
    if (!row)
      throw new BadRequestException('近 7 天最新 10 笔未查到绑定商户、门店和终端的成功交易，未启用新会话');
    return row.paySuccessTime as number;
  }
  // 固定北京时间查询区间，各页共用同一截止时间。对账时不能把截断的第一页当成今日合计。
  async today(c: Source) {
    const checked = Date.now();
    const start = Math.floor((checked + 28800000) / 86400000) * 86400000 - 28800000;
    const payments = new Map<string, Payment>();
    const deadline = Date.now() + 20000;
    let offset = 0;
    let expected: number | undefined;
    do {
      if (Date.now() >= deadline) throw Error('查询超时');
      const { list, total } = await this.query(checked, checked - start, offset, true);
      if (
        !Number.isSafeInteger(total) ||
        total < 0 ||
        (expected !== undefined && expected !== total) ||
        list.length !== Math.min(10, total - offset)
      )
        throw Error('流水分页不完整');
      expected = total;
      for (const row of normalize(c, list, checked, checked - start)) {
        if (payments.has(row.trx)) throw Error('流水分页重复');
        payments.set(row.trx, row);
      }
      offset += list.length;
    } while (offset < expected);
    if (Date.now() >= start + 86400000) throw Error('已跨日');
    return {
      checked,
      rows: [...payments.values()]
        .sort((a, b) => b.paid - a.paid)
        .map(({ paid, method, amount, trx }) => ({
          paid,
          method,
          amount,
          tail: trx.length > 6 ? trx.slice(-6) : trx.slice(-4),
        })),
    };
  }

  async snapshot(c: Source) {
    const checked = Date.now(),
      span = 7 * 86400000;
    const { list, total } = await this.query(checked, span);
    if (!Number.isInteger(total) || total < list.length || (!list.length && total > 0))
      throw Error('河马付流水不完整');
    const latest = normalize(c, list, Date.now(), span)[0];
    if (!latest && total > list.length) throw Error('未能确认绑定终端最近到账');
    return {
      state: 'ok',
      checked,
      rows: latest ? [{ paid: latest.paid, amount: latest.amount, method: latest.method }] : [],
    };
  }
}
