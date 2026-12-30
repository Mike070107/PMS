import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { config, Source, sourceKey } from './hmpay';
import { MerchantClient, LoginExpired } from './hmpay-client';
import { HmpaySessionStore, SavedAccount } from './hmpay-session.store';

type Step = {
  client: MerchantClient;
  id: string;
  expires: number;
  account?: SavedAccount;
  sms: boolean;
  attempts: number;
  busy: boolean;
};
@Injectable()
export class HmpayPortal {
  private timer?: NodeJS.Timeout;
  private challenges = new Map<string, Step>();
  private limits = new Map<string, number>();
  private next = 0;
  private running = false;
  private blocked = false;
  constructor(
    private db: DataSource,
    private store: HmpaySessionStore,
  ) {}
  onModuleInit() {
    if (!process.env.HMPAY_SOURCE) return;
    this.timer = setInterval(() => {
      this.tick().catch(() => {
        this.next = Date.now() + 10000;
      });
    }, 2500);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  private throttle(key: string, ms: number) {
    if ((this.limits.get(key) || 0) > Date.now()) throw new BadRequestException('操作过于频繁，请稍后重试');
    this.limits.set(key, Date.now() + ms);
  }
  async status(c: Source) {
    const server = await this.store.enabled(c.tenant);
    const account = (await this.store.load(c.tenant, sourceKey(c)))?.account;
    const [f] = await this.db.query('SELECT state,checked FROM hmpay_feed WHERE source=$1', [sourceKey(c)]);
    return {
      account: account
        ? { role: account.role, tail: account.mobile.length > 4 ? account.mobile.slice(-4) : '••••' }
        : undefined,
      merchantTail: c.merchant.slice(-4),
      server,
      state: server
        ? this.blocked
          ? 'login'
          : !f || Date.now() - Number(f.checked) > 210000
            ? 'offline'
            : f.state
        : 'pending',
      checked: server && f ? Number(f.checked) : null,
    };
  }
  private daily?: { key: string; result: ReturnType<MerchantClient['today']> };

  async today(c: Source) {
    const source = sourceKey(c);
    const session = await this.store.load(c.tenant, source);
    if (!session || this.blocked) throw new BadRequestException('请先登录河马付，再刷新今日到账');
    const key = JSON.stringify([source, session.binding.version]);
    if (this.daily?.key === key) return this.daily.result;
    const result = (async () => {
      const client = new MerchantClient(session.jar);
      const before = JSON.stringify([...session.jar]);
      try {
        const data = await client.today(c);
        const current = await this.store.load(c.tenant, source);
        if (!current || current.binding.version !== session.binding.version) throw Error('登录已切换');
        if (JSON.stringify([...session.jar]) !== before && JSON.stringify([...current.jar]) === before)
          await this.store.rotate(session.binding, session.jar, session.account);
        return data;
      } catch (e) {
        if (e instanceof LoginExpired) throw new BadRequestException('河马付登录已过期，请重新登录');
        throw new ServiceUnavailableException('未能获取完整的今日到账清单，请刷新重试');
      }
    })();
    this.daily = { key, result };
    try {
      return await result;
    } finally {
      if (this.daily?.result === result) this.daily = undefined;
    }
  }

  async login(c: Source, actor: number, b: any) {
    let stage = '获取图形验证码';
    const key = sourceKey(c) + ':' + actor;
    for (const [k, v] of this.challenges) if (v.expires < Date.now()) this.challenges.delete(k);
    try {
      if (b?.action === 'start') {
        this.throttle(key + 'start', 1500);
        const client = new MerchantClient(),
          id = randomUUID(),
          data = await client.challenge();
        this.challenges.set(key, {
          id,
          client,
          expires: Date.now() + 300000,
          sms: false,
          attempts: 0,
          busy: false,
        });
        return { id, ...data };
      }
      const s = this.challenges.get(key);
      if (!s || s.id !== b?.id || s.busy || s.attempts >= 5)
        throw new BadRequestException('登录请求已失效，请重新获取图形验证码');
      s.busy = true;
      try {
        if (b.action === 'send' && s.sms) {
          this.throttle(sourceKey(c) + 'sms', 60000);
          stage = '发送短信验证码';
          const result = await s.client.form('sendSMS', {});
          if (String(result.code) !== '200') throw new BadRequestException('短信发送失败，请稍后重试');
          return { sent: true };
        }
        if (b.action !== 'login') throw new BadRequestException();
        stage = s.sms ? '验证短信验证码' : '验证账号和图形验证码';
        const params: Record<string, string> = {};
        if (s.sms) {
          if (typeof b.smsCode !== 'string' || !/^\d{4,8}$/.test(b.smsCode))
            throw new BadRequestException('请填写短信验证码');
          Object.assign(params, { loginStep: '2', smsCode: b.smsCode });
        } else {
          if (b.reuse === true) {
            const saved = (await this.store.load(c.tenant, sourceKey(c)))?.account;
            if (!saved) throw new BadRequestException('未找到已保存的账号，请重新填写');
            b = { ...b, role: saved.role, mobile: saved.mobile };
          }
          if (
            typeof b.password !== 'string' ||
            !/^[a-f0-9]{194,1024}$/i.test(b.password) ||
            !['admin', 'operator'].includes(b.role) ||
            typeof b.code !== 'string' ||
            !/^\S{1,12}$/.test(b.code) ||
            typeof b.mobile !== 'string' ||
            b.mobile.length > 64 ||
            (!b.mobile && b.role === 'operator')
          )
            throw new BadRequestException('请核对登录信息');
          s.account = { role: b.role, mobile: b.mobile || c.merchant };
          Object.assign(params, {
            loginStep: '1',
            merchantNo: b.role === 'operator' ? c.merchant : '',
            mobile: b.mobile || c.merchant,
            password: b.password,
            userRole: b.role,
            codeCode: b.code,
          });
        }
        this.throttle(key + 'submit', 2000);
        s.attempts++;
        const result = await s.client.form('doLogin', params);
        if (String(result.code) === '301') throw new BadRequestException('请先在河马付官网修改密码');
        if (String(result.code) !== '200') {
          if (!s.sms && Number(result.loginMessageFlg) === 1 && result.userMobile) {
            s.sms = true;
            return { sms: true, tail: String(result.userMobile).replace(/\D/g, '').slice(-4) };
          }
          if (!s.sms && /验证码/.test(String(result.msg)))
            throw new BadRequestException('图形验证码校验未通过，请点击「换一张」后重新输入');
          throw new BadRequestException(
            s.sms ? '短信验证失败，请核对验证码' : '登录失败，请核对账号、密码并更换图形验证码',
          );
        }
        const account = s.account;
        if (!account) throw new BadRequestException('请重新登录');
        stage = '进入商户后台';
        await s.client.enter(result.msg);
        stage = '核对商户和终端流水';
        const verified = await s.client.verify(c);
        const restored = new MerchantClient(new Map(s.client.jar));
        stage = '查询最近一笔到账';
        const fresh = await restored.snapshot(c);
        if (
          fresh.state !== 'ok' ||
          Date.now() - fresh.checked > 10000 ||
          !restored.jar.size ||
          this.challenges.get(key) !== s
        )
          throw new BadRequestException('实时查询未通过，请稍后重新登录');
        stage = '保存登录会话';
        await this.db.transaction(async (m) => {
          await this.store.save(c.tenant, sourceKey(c), restored.jar, m, account);
          await this.publish(m, c, fresh);
        });
        this.challenges.delete(key);
        this.blocked = false;
        this.next = 0;
        return { verified };
      } finally {
        s.busy = false;
      }
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      const reason =
        e instanceof SyntaxError
          ? '返回格式异常'
          : e instanceof LoginExpired
            ? '会话已失效'
            : e instanceof Error && e.name === 'TimeoutError'
              ? '请求超时'
              : '失败';
      const hint =
        stage === '发送短信验证码'
          ? '请先确认是否收到短信，稍后再试'
          : stage === '获取图形验证码'
            ? '请重新获取验证码'
            : '请刷新页面后重新登录';
      throw new ServiceUnavailableException('河马付' + stage + reason + '，' + hint);
    }
  }
  private async publish(m: EntityManager, c: Source, f: { state: string; checked: number; rows: unknown[] }) {
    await m.query(
      `INSERT INTO hmpay_feed(source,checked,state,rows) VALUES($1,$2,$3,$4)
 ON CONFLICT(source) DO UPDATE SET checked=excluded.checked,state=excluded.state,rows=excluded.rows`,
      [sourceKey(c), f.checked, f.state, JSON.stringify(f.rows)],
    );
  }
  private activeUntil = 0;
  requestLatest() {
    this.activeUntil = Date.now() + 12000;
  }
  async tick() {
    if (this.running || this.blocked || Date.now() < this.next) return;
    const c = config();
    if (!c) return;
    this.running = true;
    try {
      const source = sourceKey(c),
        session = await this.store.load(c.tenant, source);
      if (!session) {
        this.next = Date.now() + 15000;
        if ((await this.store.enabled(c.tenant)) && !(await this.store.load(c.tenant, source)))
          this.blocked = true;
        return;
      }
      if (Date.now() > this.activeUntil) {
        const [f] = await this.db.query('SELECT checked,state FROM hmpay_feed WHERE source=$1', [source]);
        if (f && Date.now() - Number(f.checked) < (f.state === 'error' ? 30000 : 180000)) return;
      }
      const client = new MerchantClient(session.jar);
      const before = JSON.stringify([...session.jar]);
      let snapshot;
      try {
        snapshot = await client.snapshot(c);
      } catch (e) {
        snapshot = { state: e instanceof LoginExpired ? 'login' : 'error', checked: Date.now(), rows: [] };
      }
      await this.db.transaction(async (m) => {
        const [current] = await m.query(
          "SELECT 1 FROM tenant_configs WHERE tenant_id=$1 AND key='hmpay_session_v1' AND value->>'version'=$2 FOR UPDATE",
          [c.tenant, session.binding.version],
        );
        if (!current) return;
        await this.publish(m, c, snapshot);
        if (snapshot.state === 'login') this.blocked = true;
        if (snapshot.state === 'error') this.next = Date.now() + 10000;
      });
      if (snapshot.state === 'ok' && JSON.stringify([...session.jar]) !== before)
        await this.store.rotate(session.binding, session.jar, session.account);
    } finally {
      this.running = false;
    }
  }
}
