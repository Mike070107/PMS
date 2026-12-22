import { maskPhone } from '@pms/miniapp-ui';
import { buildDateText, buildStampText } from '../../utils/buildStamp';
import { USER_ROLE_LABELS, type MeResp } from '@pms/shared-types';
import { clearSession, getSession } from '../../utils/session';
import { cachedMeMode, clearAccessCache, rememberApprovalMode, rememberPoolMode, syncTabBar } from '../../utils/tabbar';
import { askOrderSubscribe, getSubscribeState } from '../../utils/unread';
import { refreshTabBadges, syncMaintenanceBadge } from '../../utils/badges';
import { openFeedback } from '../../utils/feedback';
import { repairExperiences } from '@pms/api-client';
import { guideHandlers } from '../../utils/guide';

// 版本号和 git hash 由发版脚本写入 utils/buildStamp.ts，别在这里手改（见那个文件的说明）

/** 传给工单池那一屏：进去切到「我报的」那一档。tabBar 页 switchTab 不能带参数 */
const OPEN_REPORTED_KEY = 'pms.staff.open_reported';
/** 传给登录页：这次是人主动退出的，别再静默登回来 */
const JUST_LOGGED_OUT_KEY = 'pms.staff.just_logged_out';

Page({
  ...guideHandlers(),
  data: {
    /** 指导层：说明文字默认收起，点右上角「?」展开，见 utils/guide.ts */
    guide: false,
    accountHelp: false,
    mode: 'me' as 'me' | 'more',
    buildText: '',
    user: null as MeResp | null,
    roleText: '',
    phoneText: '',
    /** 头像用姓名首字，没名字就用角色首字 */
    avatarText: '',
    canReport: false,
    canSeeMyRepairs: false,
    canUseMessages: true,
    /** 未读消息数，显示在「消息」入口右侧 */
    unread: 0,
    /** 维修工才有「新工单提醒」这回事 —— 单是派给他的 */
    canSubscribe: false,
    /**
     * always = 勾了「总是保持以上选择」，每次派单都会提醒；
     * banked = 没勾，但服务端还记着几条额度，用完就收不到了；
     * off    = 一条额度都没有。
     * 文案在 refreshNotifyState 里一次算好，wxml 只负责渲染
     */
    notifyState: 'off' as 'off' | 'banked' | 'always',
    notifyRemaining: 0,
    notifyTone: '' as '' | 'on' | 'partial',
    notifyStateText: '未开启',
    notifyDesc: '点击开启，勾选「总是保持以上选择」可自动补充',
    /** 代报角色：报修范围是授权小区，不是全公司，文案得说准 */
    repairDesc: '可选公司管理范围内的楼栋和房号',
    experienceAccess: { canView: false, canEdit: false, notebookCount: 0 },
    /** 公寓收费工作台：没有这一格权限的人，「更多」里连这块都不出现 */
    canSeeCashier: false,
    canCharge: false,
    /** 抄表入口：有 app:meters 查看权限才出现在「更多应用」 */
    canSeeMeters: false,
    /** 签字或检查任一授权可进入养护单，继续复用原页面。 */
    canSeeMaintenance: false,
    maintenanceCount: 0,
    maintenanceBadge: '',
  },

  /** 显示当前跑的是哪个包：改完重新上传后，忘记「选为体验版本」一眼就能看出来 */
  showBuild() {
    try {
      const info = wx.getAccountInfoSync().miniProgram;
      const envText = { develop: '开发版', trial: '体验版', release: '正式版' }[info.envVersion] || info.envVersion;
      const version = info.version || buildStampText();
      const buildDate = buildDateText(version);
      this.setData({ buildText: [envText, version, buildDate ? `更新于 ${buildDate}` : ''].filter(Boolean).join(' · ') });
    } catch {
      this.setData({ buildText: '' });
    }
  },

  onShow() {
    this.syncGuide();
    this.applyMode();
    this.showBuild();
    this.load();
  },

  async onPullDownRefresh() {
    try { await this.load(); } finally { wx.stopPullDownRefresh(); }
  },

  async load() {
    // “更多”和“我的”共用一个原生 tab 页；同页切换不一定触发 onShow，
    // custom-tab-bar 会直接调用 load，所以这里也必须重新读模式。
    this.applyMode();
    syncMaintenanceBadge(this);
    try {
      // 身份和权限都从这一份会话来（utils/session.ts），页面里不再各写角色白名单
      const [session, experienceAccess] = await Promise.all([
        getSession(this, true),
        repairExperiences.access().catch(() => ({ canView: false, canEdit: false, notebookCount: 0 })),
      ]);
      const user = session.me as MeResp;
      if (!session.hasPmsAppAccess) {
        wx.reLaunch({ url: '/pages/external-access/external-access' });
        return;
      }
      // 显示他绑的角色名 —— 现在没有「身份」这回事，角色名就是他的称呼
      const roleText = session.roleNames.join(' · ') || USER_ROLE_LABELS[user.role] || '员工';
      const reporterOnly = session.reporterOnly;
      // 授权小区在 me().reporter 里，报修范围就照它写 —— 写成「全公司」会让保安
      // 选到没授权的小区，提交时才被后端拦下（assertCanReportAt），白填一遍
      const scope = (user.reporter?.communities || []).map((c) => c.name).join('、');
      this.setData({
        user,
        roleText,
        phoneText: maskPhone(user.phone),
        avatarText: (user.name || roleText || '员').trim().charAt(0),
        canReport: session.canReport,
        canSeeMyRepairs: session.canSeeMyRepairs,
        canUseMessages: session.canUseMessages,
        canSubscribe: session.canAccept,
        repairDesc: reporterOnly
          ? (scope ? `可报 ${scope} 内任意楼栋房号` : '还没有可代报的小区，请联系物业管理员开通')
          : '可选公司管理范围内的楼栋和房号',
        experienceAccess,
        canSeeCashier: session.canSeeCashier,
        canCharge: session.canCharge,
        canSeeMeters: session.canSeeMeters,
        canSeeMaintenance: session.canInspectMaintenance || session.canSignMaintenance,
      });
      if (session.canAccept) this.refreshNotifyState();
      // 权限更新后统一刷新；同页“我的↔更多”的load也会走到这里，不另查养护接口。
      const unread = await refreshTabBadges(this);
      this.setData({ unread });
    } catch {
      // 未登录时由请求层跳转登录页
    }
  },

  applyMode() {
    const mode = cachedMeMode();
    this.setData({ mode });
    syncTabBar(this, mode);
    wx.setNavigationBarTitle({ title: mode === 'more' ? '更多' : '我的' });
  },

  onToggleAccountHelp() {
    this.setData({ accountHelp: !this.data.accountHelp });
  },

  onOpenExperience() {
    if (!this.data.experienceAccess.canView) {
      wx.showToast({ icon: 'none', title: '暂无可查看的类别笔记本' });
      return;
    }
    wx.navigateTo({ url: '/pages/experience-notes/experience-notes' });
  },

  onOpenCashier() {
    wx.navigateTo({ url: '/pages/apartment-cashier/apartment-cashier' });
  },

  onOpenMeters() {
    if (!this.data.canSeeMeters) {
      wx.showToast({ icon: 'none', title: '暂无抄表权限' });
      return;
    }
    wx.navigateTo({ url: '/pages/meters/meters' });
  },

  onOpenMaintenance() {
    if (!this.data.canSeeMaintenance) {
      wx.showToast({ icon: 'none', title: '暂无养护单权限' });
      return;
    }
    rememberApprovalMode('maintenance');
    wx.navigateTo({ url: '/pages/approvals/approvals?mode=maintenance' });
  },

  onGoRepair() {
    wx.navigateTo({ url: '/pages/repair-create/repair-create' });
  },

  /**
   * 「我的报修」= 工单池那一屏的「我报的」档（2026-08-31 从「在手工单」搬过去的）。
   *
   * 不另做一个列表页：同一批单两处各查一次、各渲染一套，迟早对不上（口径、状态文案、
   * 卡片样式）。这里只负责把人送过去并切到那一档 —— tabBar 页 switchTab 不能带参数，
   * 所以用一次性标记传话（pool 的 onShow 读完就清）。
   * 顺手把「工单池 / 派单台」的模式定成工单池：两格都有权限的人（维修组长）
   * 上次停在派单台的话，那一屏没有这三档，标记会白写。
   */
  onOpenReported() {
    try { wx.setStorageSync(OPEN_REPORTED_KEY, '1'); } catch { /* 存不下就只是没自动切档 */ }
    rememberPoolMode('pool');
    wx.switchTab({ url: '/pages/pool/pool' });
  },

  onOpenMessages() {
    wx.navigateTo({ url: '/pages/messages/messages' });
  },

  onFeedback() {
    void openFeedback();
  },

  onOpenFeedback() {
    wx.navigateTo({ url: '/pages/feedback/feedback' });
  },

  /** 用户主动点「开启新工单提醒」：要给明确反馈，不能静默失败 */
  async onEnableNotify() {
    await askOrderSubscribe(false);
    // 强制重查：刚才可能刚好 +1，缓存里还是旧余量
    await this.refreshNotifyState(true);
  },

  /**
   * 「开启新工单提醒」这一项显示的是当前状态，不是一个动作按钮 ——
   * 已经勾过「总是保持」的人再看到「开启提醒」会以为没生效，又点一遍。
   */
  async refreshNotifyState(force = false) {
    const state = await getSubscribeState(force);
    const notifyState = state.always ? 'always' : state.remaining > 0 ? 'banked' : 'off';
    // 勾了「总是保持」也要把剩余条数显出来（2026-08-31 反馈「怎么不显示剩余条数了」）：
    // 「已开启」是靠**每次点击悄悄补额度**换来的，不是微信给了长期权限 ——
    // 额度照样一条条扣。不显示的话，万一补额度那条路断了，人只会看到一个「已开启」
    // 却收不到提醒，谁都查不出问题出在哪。
    this.setData({
      notifyState,
      notifyRemaining: state.remaining,
      // 勾了「总是保持」但正好一条不剩：别用绿色「已开启」盖过去，
      // 那一下派单是收不到的，要让人看见并补一次
      notifyTone:
        notifyState === 'always'
          ? state.remaining > 0 ? 'on' : 'partial'
          : notifyState === 'banked' ? 'partial' : '',
      notifyStateText:
        notifyState === 'always'
          ? `已开启 · 剩 ${state.remaining} 条`
          : notifyState === 'banked'
            ? `还能提醒 ${state.remaining} 条`
            : '未开启',
      notifyDesc:
        notifyState === 'always'
          ? state.remaining > 0
            ? '切换底栏或打开工单时自动补充提醒次数'
            : '次数已用完，点击补充或打开工单自动补充'
          : notifyState === 'banked'
            ? '点击续订，勾选「总是保持以上选择」可自动补充'
            : '点击开启，勾选「总是保持以上选择」可自动补充',
    });
  },

  async onLogout() {
    const res = await wx.showModal({
      title: '退出登录',
      content: '退出后需重新验证身份，微信绑定不会解除',
    });
    if (!res.confirm) return;
    getApp<{ clearTokens: () => void }>().clearTokens();
    // 身份、权限、会话缓存都要清掉：换个人登进来，tabBar 和各页面不该还按上一个人的权限渲染
    clearAccessCache();
    clearSession();
    /**
     * 关键的一步：告诉登录页「这次是人主动退出的，别再静默登回来」。
     *
     * 登录页 onLoad 会拿 wx.login 的 code 直接换 token（微信 openid 早就绑好了），
     * 所以清掉 token 跳过去之后，它一进页面就又把人登了进来、switchTab 回工单池 ——
     * 屏幕上一闪，看起来就是「点了退出没反应，退不出去」（2026-08-31 反馈）。
     * 想换个手机号登录的人更是被锁死在原账号里。
     */
    try { wx.setStorageSync(JUST_LOGGED_OUT_KEY, '1'); } catch { /* 存不下最多是又静默登回去 */ }
    wx.reLaunch({ url: '/pages/login/login' });
  },
});
