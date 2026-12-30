import { meters } from '@pms/api-client';
import type { MeterRow, MeterSummaryResp, MeterType } from '@pms/api-client';
import { getSession } from '../../utils/session';
import { formatMeterTime, meterErrText } from '../../utils/meter';

interface MeterCard extends MeterRow {
  unpaidYuan: string;
  lastReadingText: string;
}

interface SummaryView extends MeterSummaryResp {
  charges: MeterSummaryResp['charges'] & { outstandingYuan: string };
}

Page({
  data: {
    keyword: '',
    appliedKeyword: '',
    coverage: 0,
    type: '' as '' | MeterType,
    scope: 'active' as 'active' | 'due' | 'disabled' | 'all',
    scopes: [
      { key: 'active', label: '启用中' },
      { key: 'due', label: '本月未抄' },
      { key: 'disabled', label: '已停用' },
      { key: 'all', label: '全部' },
    ],
    rows: [] as MeterCard[],
    total: 0,
    page: 1,
    hasMore: false,
    summary: null as SummaryView | null,
    loading: false,
    error: '',
    canView: true,
    canSubmit: false,
    typeOptions: [
      { key: '', label: '全类型' },
      { key: 'water', label: '水表' },
      { key: 'electricity', label: '电表' },
      { key: 'gas', label: '燃气' },
      { key: 'heat', label: '热量' },
    ],
  },

  requestId: 0,

  onShow() {
    void this.load(true);
  },

  onPullDownRefresh() {
    void this.load(true).finally(() => wx.stopPullDownRefresh());
  },

  onReachBottom() {
    if (this.data.hasMore && !this.data.loading) void this.load(false);
  },

  async load(reset = true) {
    if (!reset && this.data.loading) return;
    const request = this.requestId = (this.requestId || 0) + 1;
    this.setData({ loading: true, error: '', ...(reset ? { rows: [], hasMore: false } : {}) });
    try {
      const session = await getSession(this, reset);
      if (request !== this.requestId) return;
      if (!session.canSeeMeters) {
        this.setData({ canView: false, loading: false });
        return;
      }
      const { scope } = this.data;
      const type = this.data.type || undefined;
      const page = reset ? 1 : this.data.page + 1;
      const [list, summary] = await Promise.all([
        meters.list({
          keyword: this.data.appliedKeyword || undefined,
          meterType: type,
          status: scope === 'all' ? undefined : scope === 'due' ? 'active' : scope,
          due: scope === 'due',
          page,
          pageSize: 10,
        }),
        reset ? meters.summary() : Promise.resolve(this.data.summary),
      ]);
      if (request !== this.requestId) return;
      const pageRows: MeterCard[] = list.rows.map((row) => ({
        ...row,
        unpaidYuan: (row.unpaidCents / 100).toFixed(2),
        lastReadingText: row.lastReadingAt ? formatMeterTime(row.lastReadingAt) : '还没抄过',
      }));
      const rows = reset ? pageRows : [...this.data.rows, ...pageRows];
      const summaryView: SummaryView | null = summary
        ? {
            ...summary,
            charges: {
              ...summary.charges,
              outstandingYuan: (summary.charges.outstanding / 100).toFixed(2),
            },
          }
        : null;
      this.setData({
        canView: true,
        coverage: summary?.meters.active ? Math.round(100 * (1 - summary.meters.due / summary.meters.active)) : 0,
        rows,
        total: list.total,
        page,
        hasMore: rows.length < list.total,
        summary: summaryView,
        canSubmit: session.canSubmitReading,
        loading: false,
      });
    } catch (e) {
      if (request !== this.requestId) return;
      this.setData({ error: meterErrText(e), loading: false });
    }
  },

  onKeyword(event: any) {
    this.setData({ keyword: event.detail.value });
  },

  onSearch() {
    this.setData({ appliedKeyword: this.data.keyword.trim() });
    void this.load(true);
  },

  onClearKeyword() {
    this.setData({ keyword: '', appliedKeyword: '', type: '', scope: 'active' });
    void this.load(true);
  },

  onType(event: any) {
    const type = event.currentTarget.dataset.type || '';
    this.setData({ type });
    void this.load(true);
  },

  onScope(event: WechatMiniprogram.BaseEvent) {
    const scope = event.currentTarget.dataset.scope;
    if (scope === this.data.scope || !this.data.scopes.some(item => item.key === scope)) return;
    this.setData({ scope });
    void this.load(true);
  },

  onDueList() {
    this.setData({ scope: 'due', keyword: '', appliedKeyword: '', type: '' });
    void this.load(true);
  },

  openScanned(row: MeterRow) {
    const page = this.data.canSubmit && row.status === 'active' ? 'meter-read' : 'meter-detail';
    wx.navigateTo({ url: `/pages/${page}/${page}?id=${row.id}` });
  },

  onScan() {
    wx.scanCode({
      onlyFromCamera: false,
      scanType: ['qrCode', 'barCode'],
      success: async (res) => {
        // 微信小程序码通过 path 返回页面和 scene，普通二维码和条码仍使用 result。
        const path = String(res.path || '');
        const scene = /^\/?pages\/meter-read\/meter-read\?/.test(path)
          ? /[?&]scene=m(?:=|%3D)(M\.\d{1,10}\.\d{4,5})(?:&|$)/i.exec(path)
          : null;
        const code = scene ? scene[1] : String(res.result || '').trim();
        if (!code) return;
        try {
          wx.showLoading({ title: '查找仪表' });
          const found = await meters.lookup(code);
          wx.hideLoading();
          if (!found.rows.length) {
            const modal = await wx.showModal({
              title: '没有找到这块表',
              content: `二维码/表号「${code}」不在你的数据范围内。可以按表号搜索，或联系管理员建档。`,
              confirmText: '按表号搜',
            });
            if (modal.confirm) {
              this.setData({ keyword: code, appliedKeyword: code, type: '', scope: 'all' });
              void this.load(true);
            }
            return;
          }
          if (found.rows.length === 1) {
            this.openScanned(found.rows[0]);
            return;
          }
          wx.showActionSheet({
            itemList: found.rows.map((row) => `${row.meterNo} · ${row.name || row.installAddress || '未命名'}`),
            success: (choice) => {
              const row = found.rows[choice.tapIndex];
              if (row) this.openScanned(row);
            },
          });
        } catch (e) {
          wx.hideLoading();
          wx.showToast({ icon: 'none', title: meterErrText(e) });
        }
      },
      fail: () => undefined,
    });
  },

  onRead(event: any) {
    if (!this.data.canSubmit) {
      wx.showToast({ icon: 'none', title: '只有查看权限，不能提交读数' });
      return;
    }
    const id = event.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: `/pages/meter-read/meter-read?id=${id}` });
  },

  onDetail(event: any) {
    const id = event.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: `/pages/meter-detail/meter-detail?id=${id}` });
  },

  onOpenMe() {
    wx.switchTab({ url: '/pages/me/me' });
  },

  onRetry() {
    void this.load(true);
  },
});
