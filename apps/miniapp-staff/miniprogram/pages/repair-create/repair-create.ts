import { chooseRepairMedia } from '@pms/miniapp-ui';
import { address, auth, repairs, upload } from '@pms/api-client';
import type {
  ParsedRepairAddress,
  PublicRepairType,
} from '@pms/api-client/src/endpoints/repairs';
import {
  classifyRepairType,
  contactFillHint,
  DEFAULT_CONTENT_SUGGESTIONS,
  DEFAULT_LOCATION_SUGGESTIONS,
  detectUrgency,
  extractContact,
  extractFaultDescription,
  formatReporterRoomLabel,
  mergeExtractedContact,
  REPAIR_TYPE_OPTIONS,
  urgencyReason,
} from '@pms/shared-types';
import {
  shouldDetectAddress,
  composeDetectedAddress,
  detectRepairAddress,
} from '../../utils/address-detect';
import { createHoldToTalk, speechErrorTip, type HoldToTalk } from '@pms/miniapp-ui';
import { loadAddressBook } from '../../utils/address-picker';
import { goBack, swipeBackHandlers } from '../../utils/navigation';
import { customNavLayout } from '../../utils/custom-nav';
import { guideHandlers } from '../../utils/guide';
import { consumeRepairFormHandoff, saveRepairFormHandoff } from '../../utils/repair-form-handoff';

/**
 * 提交前把描述里的地址剥掉。地址已经单独放进 addressText，描述只该留故障本身。
 *
 * 传 matchedRaw（地址在原话里占的整段，含小区名），不要传归一化的 matchedText ——
 * 那份不含小区名，剥完描述里会剩个「枫桦景苑」（2026-08-31 用户实际看到的）。
 * 只说地址时留空，由表单要求补充故障。
 */
function stripAddress(content: string, matchedRaw?: string | null): string {
  const full = content.trim();
  if (!matchedRaw) return full;
  return extractFaultDescription(full, { addressText: matchedRaw, allowEmpty: true }).trim();
}

/**
 * 员工端报修：维修工 / 办公室巡查发现问题顺手提单。
 *
 * 地址选法照搬业主端「一键报修」的工作人员模式 —— 三级地址簿，全公司范围，
 * 任何一级都能停下（停在小区/楼栋 = 公共区域）；描述里说了地址（「一期24号大门」）
 * 同样自动识别并覆盖手选位置（判断口径见 utils/address-detect）。
 * 联系人默认是本人；工单来源标为「员工小程序提交」，身份会标成「xx（维修工代报）」。
 * 语音输入走微信「同声传译」插件（普通话），识别结果落到可编辑文本框。
 */

/**
 * 语音输入用微信官方「同声传译」插件（员工端小程序后台已添加）。
 * 插件只支持普通话 / 英文 / 粤语，没有上海话，所以按钮上写明「普通话」，
 * 识别结果一律落到可编辑的文本框里，说不准能自己改。
 * 插件加载失败（比如后台被移除）时 requirePlugin 抛错，捕获后隐藏语音按钮，打字照常。
 */
let speechManager: any = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  speechManager = requirePlugin('WechatSI').getRecordRecognitionManager();
} catch {
  speechManager = null;
}

/** 按住说话的按压状态机，bindSpeech() 里创建；插件不可用时一直是 null */
let hold: HoldToTalk | null = null;

const PHONE_RE = /^1[3-9]\d{9}$/;

interface PickedPlace {
  communityId: number;
  communityName: string;
  buildingId: number | null;
  buildingText: string;
  houseId: number | null;
  roomNo: string;
  fullText: string;
  isPublicArea: boolean;
  spotName?: string;
}

Page({
  onShow() { this.syncGuide(); },
  ...guideHandlers(),
  data: {
    panelMode: '',
    showSuggestions: false,
    reviewRows: [] as {label: string; value: string}[],
    typeHints: [] as string[],

    /** 指导层：说明文字默认收起，点右上角「?」展开，见 utils/guide.ts */
    guide: false,
    /** 自定义导航按胶囊位置排（右侧留白 / 顶边 / 高度），见 utils/custom-nav.ts */
    nav: { padRight: 0, top: 0, height: 0 },
    /** 地址选择器开着没（组件 openchange 事件同步过来），系统返回要先关它 */
    pickerOpen: false,
    /** page-container 关过一次后要 show 假→真一次才会再拦返回，用这个脉冲一下 */
    overlayPulse: false,
    communityId: null as number | null,
    buildingId: null as number | null,
    houseId: null as number | null,
    placeText: '',
    bookReady: false,
    bookLoading: true,

    /** 只有停在小区/楼栋级（公共区域）才问「具体在哪」 */
    showSpot: false,
    spotText: '',
    spotSuggestions: DEFAULT_LOCATION_SUGGESTIONS,

    contactName: '',
    contactPhone: '',

    typeOptions: REPAIR_TYPE_OPTIONS as Array<{ value: string; label: string }>,
    typeLabels: REPAIR_TYPE_OPTIONS.map((item) => item.label),
    typeIndex: -1,
    content: '',
    contentSuggestions: DEFAULT_CONTENT_SUGGESTIONS,
    contentSuggestTitle: '猜你想输',

    /** 描述里识别出的地址；识别到就替换手选位置展示，点 × 恢复 */
    detected: null as ParsedRepairAddress | null,

    /**
     * 描述里说了「急修 / 加急 / 抢修」→ 这单按紧急处理（判定见 shared-types 的
     * detectUrgency，随手拍走的是同一份）。认出来才显示那一行，点一下取消、再点标回来。
     */
    urgent: false,
    urgentMatched: '',
    urgentReasonText: '',

    /** 「一句话填单」的识别痕迹，摆出来让人核对：判成什么类型、按哪个词判的 */
    autoTypeHint: '',
    /** 联系人/电话是自动填的，提示一句，认错了好改 */
    autoContactHint: '',

    hasSpeech: !!speechManager,
    recording: false,
    /** 手指按着、插件的 onStart 还没回来的那几百毫秒：按下就变色，不然人以为没按上
        （2026-09-14 反馈「按了没反应」，判定和提示都在 createHoldToTalk 里） */
    pressing: false,
    /** 语音识别的实时中间结果，让用户知道在听 */
    partial: '',

    attachments: [] as string[],
    uploading: false,
    mediaPosters: {} as Record<string, string>,
    submitting: false,
    errors: { place: '', type: '', content: '', phone: '' },
    /** 代报角色才有值：提示他能报哪几个小区 */
    scopeHint: '',
  },

  types: [] as PublicRepairType[],
  /** 人手动选过类型 / 改过联系人电话，之后自动识别一律不覆盖 */
  typePickedByUser: false,
  /** 系统自动判出来的类型编码，提交时随单带上做负样本比对 */
  predictedType: '',
  contactTouched: false,
  /** 联系人/电话当前是 loadMe 填的默认值（登录人）——描述里认出别人时可以顶掉 */
  contactIsDefault: false,
  phoneIsDefault: false,
  phoneTouched: false,
  /** 公区报修已经按原话处理过联系人后，不允许异步 loadMe 再把登录人默认值补回来 */
  suppressContactDefaults: false,
  /** 当前角色可见小区；null = 全公司，空数组 = 一个小区都没授权 */
  reportCommunityIds: null as number[] | null,
  /** 地址簿缓存必须带登录人和范围，避免同一台手机切账号后看到上个人的数据 */
  addressCacheScope: 'staff:unknown',
  detectTimer: 0 as number,
  /** 人自己点过「紧急」那一行之后，就别再被自动判定覆盖 */
  urgentTouched: false,
  /** 人改过具体位置后，后续语音识别不能再覆盖。 */
  spotTouched: false,
  /** 完整表单里直接口述的原始分段；提交时单独留档，不塞回故障描述。 */
  sourceSegments: [] as string[],
  /** 随手拍已经判出的类型，等类型词表加载完后再安全映射到下拉框。 */
  handoffRepairType: '' as string,
  /** 随手拍转过来的原话。它和「问题描述」框里的文字不是同一份，识别守卫要认它 */
  handoffRaw: '' as string,
  dismissedMatch: '' as string,

  /**
   * q.content / q.attachments：从「随手拍」转过来的。
   * 那边已经说过一遍话、拍过照了，转到完整表单只是为了逐项改，
   * 不能让人从头再来一次。
   */
  onLoad(q: Record<string, string>) {
    this.setData({ nav: customNavLayout() });
    this.bindSpeech();
    this.loadTypes();
    const storedHandoff = q?.handoff === '1' ? consumeRepairFormHandoff() : null;
    const handoff = storedHandoff?.content || decodeURIComponent(q?.content || '').trim();
    // 随手拍那边剥干净的描述进「问题描述」框，原话只用来做识别 ——
    // 剥过的话里已经没有联系人和电话了，拿它去抽只会抽出个空
    const rawSpeech = storedHandoff?.sourceText || decodeURIComponent(q?.raw || '').trim();
    this.handoffRaw = rawSpeech;
    const media = storedHandoff?.attachments || decodeURIComponent(q?.attachments || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (media.length) this.setData({ attachments: media });
    if (storedHandoff) {
      const detected = storedHandoff.detected;
      this.suppressContactDefaults = !!(storedHandoff.sourceText || storedHandoff.contactName || storedHandoff.contactPhone);
      this.typePickedByUser = !!storedHandoff.manualType;
      this.urgentTouched = !!storedHandoff.manualUrgent;
      this.spotTouched = !!storedHandoff.specificLocation;
      this.contactIsDefault = false;
      this.phoneIsDefault = false;
      this.handoffRepairType = storedHandoff.repairType;
      this.predictedType = storedHandoff.repairType;
      this.setData({
        content: storedHandoff.content,
        mediaPosters: storedHandoff.mediaPosters || {},
        detected: storedHandoff.manualPlace ? null : detected,
        communityId: detected?.communityId ?? null,
        buildingId: detected?.buildingId ?? null,
        houseId: detected?.houseId ?? null,
        placeText: detected?.addressText || '',
        showSpot: !!detected?.matched && detected.level !== 'house',
        spotText: storedHandoff.specificLocation,
        contactName: storedHandoff.contactName,
        contactPhone: storedHandoff.contactPhone,
        urgent: storedHandoff.urgent,
      });
    }
    if (handoff) {
      if (!storedHandoff) this.setData({ content: handoff });
      // 有原话就用原话认（地址/联系人/电话/类型都在里面），没有就退回描述本身
      // 新版交接已携带同一次识别的完整字段，不再异步重跑后覆盖它；旧链接继续兼容。
      if (!storedHandoff) this.scheduleDetect(rawSpeech || handoff);
    }
    // 地址簿范围取决于身份（代报角色只能报授权小区），所以先 me() 再拉地址簿，
    // 别并行 —— 并行的话保安会先看到全公司地址簿，选完提交才被后端拦下
    this.loadMe().then(() => this.loadBook());
  },

  onUnload() {
    if (this.detectTimer) clearTimeout(this.detectTimer);
  },

  // 退无可退时回 tab 页 + 左边缘右滑返回，见 utils/navigation.ts
  switchToVoice() {
    const d = this.data;
    if (d.recording || d.pressing || d.uploading || d.submitting) return;
    const selected = d.typeOptions[d.typeIndex];
    const manualPlace = !d.detected?.matched && !!d.communityId;
    const detected: ParsedRepairAddress | null = manualPlace ? {
      matched: true, level: d.houseId ? 'house' : d.buildingId ? 'building' : 'community',
      communityId: d.communityId!, buildingId: d.buildingId, houseId: d.houseId,
      addressText: d.placeText, specificLocation: d.spotText,
    } : d.detected;
    saveRepairFormHandoff({
      content: d.content, sourceText: this.handoffRaw || this.sourceSegments.join('；') || d.content,
      attachments: d.attachments, mediaPosters: d.mediaPosters, detected, manualPlace,
      contactName: d.contactName, contactPhone: d.contactPhone, specificLocation: d.spotText,
      repairType: selected?.value || '', typeLabel: selected?.label, manualType: this.typePickedByUser,
      urgent: d.urgent, manualUrgent: this.urgentTouched,
    });
    wx.redirectTo({ url: '/pages/quick-repair/quick-repair?handoff=1',
      fail: () => wx.showToast({ icon: 'none', title: '切换失败，请重试' }) });
  },
  openPlace() {
    const picker = this.selectComponent('#placePicker');
    if (!picker) return wx.showToast({ icon: 'none', title: '地址选择器尚未就绪，请重试' });
    picker.onOpen();
    if (!this.data.bookReady && !this.data.bookLoading) void this.loadBook();
  },
  onBack() {
    this.onEdgeBack();
  },
  /**
   * 返回按层退：地址选择器开着就先在它里面退一级（房号 → 楼栋 → 小区），退到顶再关掉它；
   * 选择器没开才退页面（2026-09-05 反馈，见 utils/navigation.ts）。
   */
  onPickerOpenChange(e: WechatMiniprogram.CustomEvent<{ open: boolean }>) {
    this.setData({ pickerOpen: !!e.detail.open });
  },

  /** 系统级返回被 page-container 拦下：选择器开着就按层退（同 onEdgeBack），再把拦截器挂回去 */
  onOverlayLeave() {
    if (this.data.pickerOpen || this.data.panelMode) this.onEdgeBack();
    this.setData({ overlayPulse: true }, () => this.setData({ overlayPulse: false }));
  },

  onEdgeBack() {
    if (this.data.panelMode) return this.closePanel();
    const picker = this.selectComponent('#placePicker') as
      | (WechatMiniprogram.Component.TrivialInstance & { data: { open?: boolean; level?: string } })
      | null;
    if (picker?.data?.open) {
      if (picker.data.level && picker.data.level !== 'community') picker.onBack();
      else picker.onClose();
      return;
    }
    goBack();
  },
  ...swipeBackHandlers(),

  /**
   * 不再由端上逐个小区拼地址簿：后台根据当前业务角色的数据范围统一收窄，
   * 管理处角色只能拿到该管理处的小区；空范围就返回空集。
   */
  async loadBook() {
    try {
      const scope = this.reportCommunityIds;
      const bookPromise = scope === null
        ? loadAddressBook(undefined, this.addressCacheScope)
        : scope.length
          ? Promise.all(scope.map((id) => loadAddressBook(id, this.addressCacheScope).catch(() => [])))
              .then((groups) => Array.from(
                new Map(
                  groups.flat()
                    // 兼容后台尚未更新时「选一个分期顺带返回同组其它分期」的旧行为。
                    .filter((item) => scope.includes(item.id))
                    .map((item) => [item.id, item] as const),
                ).values(),
              ))
          : Promise.resolve([]);
      const [book, spots] = await Promise.all([bookPromise, address.communitySpots().catch(() => [])]);
      this.setData({ bookReady: book.length > 0, bookLoading: false }, () => {
        // 选择器常驻页面根部，自动识别和手选切换时复用同一份地址簿。
        const picker = this.selectComponent('#placePicker');
        if (picker) picker.setBook(book, spots);
      });
    } catch (e: any) {
      this.setData({ bookLoading: false });
      wx.showToast({ icon: 'none', title: e?.message || '地址簿加载失败，下拉重试' });
    }
  },

  async loadTypes() {
    try {
      const types = await repairs.types();
      if (!types.length) return;
      this.types = types;
      this.setData({
        typeOptions: types.map((item) => ({ value: item.repairType, label: item.label })),
        typeLabels: types.map((item) => item.label),
      });
      if (this.handoffRepairType) {
        const index = types.findIndex((item) => item.repairType === this.handoffRepairType);
        if (index >= 0) {
          this.setData({
            typeIndex: index,
            contentSuggestions: (types[index].keywords || []).slice(0, 8),
            contentSuggestTitle: `${types[index].label}·猜你想输`,
            autoTypeHint: this.typePickedByUser ? '' : '已带入语音识别结果，可手动修改',
          });
        }
      }
      // 从随手拍带描述进来时，首次识别跑在词表加载完之前，判不出类型；这里补判一次
      if (this.data.content && !this.handoffRepairType) this.autoFillFromText(this.data.content);
    } catch {
      // 拉不到就用内置类型，别挡住报修
    }
  },

  /** 联系人默认本人：系统已知的直接预填，允许改。顺带取回角色的数据范围 */
  async loadMe() {
    try {
      const me = await auth.me();
      const grants = me.reporter?.communities || [];
      const accessScope = me.access?.scopeAll === false
        ? (me.access.communityIds ?? [])
        : null;
      // reporter 是旧代报授权口径；员工统一角色上线后以 access 为准。
      // 保留前者兼容尚未迁完的账号，但绝不把空数组解释成全公司。
      this.reportCommunityIds = grants.length
        ? grants.map((c) => c.id)
        : accessScope;
      this.addressCacheScope = `staff:${me.id}:${
        this.reportCommunityIds === null ? 'all' : this.reportCommunityIds.join(',') || 'none'
      }`;
      // 登录人的姓名和电话是**一对**，只在两项都还空着（或都还是默认值）、且没人动过时一起带入。
      // 描述可能先于这里认出了别人（语音报修转过来的话一进页面就识别，账号信息这时还没回来）：
      // 那时名字已经是别人的，绝不能再把登录人的电话补到那个名字后面 ——
      // 2026-09-07 Mike 第 N 次反馈「报修人是描述里认出来的，电话却还是登录人的」，就是这条竞态。
      const patch: Record<string, string> = {};
      const nobodyTouched = !this.contactTouched && !this.phoneTouched;
      const bothEmptyOrDefault =
        (!this.data.contactName || this.contactIsDefault) &&
        (!this.data.contactPhone || this.phoneIsDefault);
      if (!this.suppressContactDefaults && nobodyTouched && bothEmptyOrDefault) {
        if (!this.data.contactName && me.name) {
          patch.contactName = me.name;
          this.contactIsDefault = true;
        }
        if (!this.data.contactPhone && me.phone) {
          patch.contactPhone = me.phone;
          this.phoneIsDefault = true;
        }
      }
      this.setData({
        ...patch,
        scopeHint: grants.length
          ? `你可报修的范围：${grants.map((c) => c.name).join('、')}`
          : this.reportCommunityIds === null
            ? ''
            : this.reportCommunityIds.length
              ? `当前按${(me.access?.offices || []).map((o) => o.name).join('、') || '业务角色范围'}显示`
              : '当前业务角色还没有配置可报修的小区，请联系管理员',
      });
    } catch {
      // 拿不到就让人自己填
    }
  },

  onPullDownRefresh() {
    this.loadBook().finally(() => wx.stopPullDownRefresh());
  },

  // ---------------- 位置 ----------------

  onPlacePicked(e: WechatMiniprogram.CustomEvent<PickedPlace>) {
    const picked = e.detail;
    this.dismissedMatch = this.data.detected?.matchedText || this.dismissedMatch;
    this.setData({
      detected: null,
      communityId: picked.communityId,
      buildingId: picked.buildingId,
      houseId: picked.houseId,
      placeText: picked.fullText,
      showSpot: picked.isPublicArea,
      spotText: picked.isPublicArea ? picked.spotName || '' : '',
      'errors.place': '',
    });
    this.spotTouched = !!picked.spotName;
  },

  onSpotText(e: WechatMiniprogram.Input) {
    this.spotTouched = true;
    this.setData({ spotText: e.detail.value });
  },

  onPickSpot(e: WechatMiniprogram.BaseEvent) {
    this.spotTouched = true;
    this.setData({ spotText: String(e.currentTarget.dataset.text || '') });
  },

  // ---------------- 描述里的地址识别 ----------------

  /**
   * 「一句话填单」：从描述里把能认的都认出来，认不出的就不动。
   *
   * 类型走 classifyRepairType，依据是后台配的「猜你想输」关键词 —— 那份词表本身
   * 由历史报修归纳出来（见 /repair-suggestions），所以单子越多判得越准，
   * 不用另外维护一张分类词表。
   * 联系人和电话走 extractContact（中文数字、分隔符都处理过）。
   *
   * 三条硬规矩：
   * 1. 人手动选过/填过的，绝不覆盖 —— 自动识别只负责省事，不负责跟人抢方向盘；
   * 2. 认出来的都留一句提示（按哪个词判的、谁是自动填的），认错时一眼能看见；
   * 3. 认不出就保持空白，不瞎猜；
   * 4. 电话被描述里的号码顶掉、这句话又没说是谁时，默认联系人（登录人）一起清空 ——
   *    号码换人了，那个名字就一定不对，留着会拼出「张保安 + 业主的号」的假联系人。
   */
  autoFillFromText(content: string) {
    const text = String(content || '').trim();
    if (!text) return;

    // ---- 报修类型 ----
    if (!this.typePickedByUser && this.types.length) {
      const hit = classifyRepairType(text, this.types);
      if (hit) {
        const index = this.types.findIndex((item) => item.repairType === hit.repairType);
        if (index >= 0 && index !== this.data.typeIndex) {
          const keywords = (this.types[index].keywords || []).filter(Boolean).slice(0, 8);
          this.setData({
            typeIndex: index,
            'errors.type': '',
            contentSuggestions: keywords.length ? keywords : DEFAULT_CONTENT_SUGGESTIONS,
            contentSuggestTitle: hit.label + '·猜你想输',
            autoTypeHint: `按「${hit.matched.slice(0, 2).join('、')}」自动判为${hit.label}，不对可改`,
          });
          // 记下来：提交时和人最终选的一比，不一致就是一条负样本
          this.predictedType = hit.repairType;
        }
      }
    }

    // ---- 联系人 / 电话 ----
    // 合并规则（空着的/默认值可被顶掉、手改过的不动、电话换人则清空默认联系人）
    // 统一在 shared-types 的 mergeExtractedContact 里，别在页面里再写一套
    const merged = mergeExtractedContact(extractContact(text), {
      name: this.data.contactName,
      phone: this.data.contactPhone,
      nameIsDefault: this.contactIsDefault,
      phoneIsDefault: this.phoneIsDefault,
      nameTouched: this.contactTouched,
      phoneTouched: this.phoneTouched,
    });
    this.contactIsDefault = merged.nameIsDefault;
    this.phoneIsDefault = merged.phoneIsDefault;
    const patch: Record<string, string> = {};
    if (merged.name !== undefined) patch.contactName = merged.name;
    if (merged.phone !== undefined) {
      patch.contactPhone = merged.phone;
      patch['errors.phone'] = '';
    }
    const hint = contactFillHint(merged);
    if (hint) patch.autoContactHint = hint;
    if (Object.keys(patch).length) this.setData(patch);
  },

  scheduleDetect(content: string) {
    if (this.detectTimer) clearTimeout(this.detectTimer);
    // 类型/联系人/电话/紧急都不受地址关键词限制，任何一次输入都跟着识别。
    // 描述框、猜你想输、语音、随手拍转过来的话都走到这里，新增入口只要调它就自动跟上
    this.autoFillFromText(content);
    this.refreshUrgency(content);
    if (!shouldDetectAddress(content)) {
      if (this.data.detected && !this.data.detected.matched) this.setData({ detected: null });
      return;
    }
    // 停 1.2 秒再识别（原 400ms）：打字中途每停一下就调一次大模型太浪费（2026-09-05 查费用）
    this.detectTimer = setTimeout(() => this.detectAddress(content), 1200) as unknown as number;
  },

  async detectAddress(content: string) {
    // 打字的走省钱模式（规则先撞库）；随手拍转过来的原话仍要模型整理描述和联系人，不省
    const res = await detectRepairAddress(content, this.data.communityId ?? undefined, {
      lite: content !== this.handoffRaw,
    });
    // 结果回来时文字可能已经变了，只认最新一次输入。
    // 随手拍转过来的原话是个例外：它本来就和描述框里的文字不同（描述已剥掉地址），
    // 不放行的话地址识别结果会被这条守卫直接丢掉
    if (content !== this.data.content && content !== this.handoffRaw) return;
    if (!res) {
      if (this.data.detected) this.setData({ detected: null });
      return;
    }
    if (res.matchedText && res.matchedText === this.dismissedMatch) return;
    const patch: Record<string, unknown> = { detected: this.data.communityId && !this.data.detected?.matched ? null : res };
    if (patch.detected && res.matched && content === this.data.content) {
      patch.content = stripAddress(content, res.matchedRaw || res.matchedText);
    }
    if (patch.detected && !this.spotTouched && res.matched && res.level !== 'house') {
      patch.spotText = res.specificLocation || res.spotName || '';
    }
    const aiType = res.ai?.repairType;
    if (aiType && !this.typePickedByUser) {
      const local = classifyRepairType(content, this.types);
      const lower = content.toLowerCase();
      const explicit = !!local?.matched.some((word) => lower.includes(word.toLowerCase()));
      const index = this.types.findIndex((item) => item.repairType === aiType);
      if ((res.ai?.sampleMatched || !explicit) && index >= 0) {
        this.predictedType = aiType;
        patch.typeIndex = index;
        patch.autoTypeHint = res.ai?.sampleMatched
          ? '已采用后台确认过的识别样例，可手动修改'
          : 'AI 按设备场景识别，可手动修改';
        patch.contentSuggestions = (this.types[index].keywords || []).slice(0, 8);
        patch.contentSuggestTitle = `${this.types[index].label}·猜你想输`;
      }
    }
    if (res.publicArea && res.reporterRoomNo) {
      /**
       * 公区单里的房号表示“哪一户报的”，不是维修地点。联系人只认原话明确说出的值：
       * 两项都说就都填；只说一项就把另一项登录人默认值清掉；都没说就用房号作姓名、电话留空。
       */
      this.suppressContactDefaults = true;
      const spoken = extractContact(content);
      const spokenName = spoken.name || (res.ai?.contactName || '').trim();
      const spokenPhone = spoken.phone || (/^1\d{10}$/.test(res.ai?.phone || '') ? res.ai?.phone || '' : '');
      const roomLabel = formatReporterRoomLabel(res.buildingText, res.reporterRoomNo);
      if (!this.contactTouched) {
        patch.contactName = spokenName || roomLabel;
        this.contactIsDefault = false;
      }
      if (!this.phoneTouched) {
        patch.contactPhone = spokenPhone;
        patch['errors.phone'] = '';
        this.phoneIsDefault = false;
      }
      patch.autoContactHint = spokenName || spokenPhone
        ? '已按原话填写联系人信息；没说的项目已清空，避免混用登录人资料'
        : `公共区域报修未留联系人，已用房号 ${roomLabel} 作为联系人标识`;
    } else {
      // 模型认出的联系人 / 电话也走同一份合并规则（和正则识别那条路一样）：手改过的不动、
      // 登录人默认值可被顶掉、只认出姓名就把默认电话一起清掉 —— 姓名和电话必须是同一个人的。
      // 原来这里只填「空着的」，默认名占着位就填不进去、默认电话却留着，成对规则被绕开了。
      const aiPhone = /^1\d{10}$/.test(res.ai?.phone || '') ? res.ai?.phone || '' : '';
      const merged = mergeExtractedContact(
        { ...extractContact(''), name: (res.ai?.contactName || '').trim(), phone: aiPhone },
        {
          name: this.data.contactName,
          phone: this.data.contactPhone,
          nameIsDefault: this.contactIsDefault,
          phoneIsDefault: this.phoneIsDefault,
          nameTouched: this.contactTouched,
          phoneTouched: this.phoneTouched,
        },
      );
      this.contactIsDefault = merged.nameIsDefault;
      this.phoneIsDefault = merged.phoneIsDefault;
      if (merged.name !== undefined) patch.contactName = merged.name;
      if (merged.phone !== undefined) {
        patch.contactPhone = merged.phone;
        patch['errors.phone'] = '';
      }
      const hint = contactFillHint(merged);
      if (hint) patch.autoContactHint = hint;
    }
    this.setData(patch);
  },

  onDismissDetected() {
    this.dismissedMatch = this.data.detected?.matchedText || '';
    this.setData({
      detected: null, communityId: null, buildingId: null, houseId: null, placeText: '', showSpot: false,
      ...(!this.spotTouched ? { spotText: '' } : {}),
    });
  },

  // ---------------- 类型与描述 ----------------

  onPickType(e: WechatMiniprogram.PickerChange) {
    // 人手动选过，之后再改描述也不许自动覆盖
    this.typePickedByUser = true;
    const index = Number(e.detail.value);
    const type = this.types[index];
    const keywords = (type?.keywords || []).filter(Boolean).slice(0, 8);
    this.setData({
      typeIndex: index,
      'errors.type': '',
      contentSuggestions: keywords.length ? keywords : DEFAULT_CONTENT_SUGGESTIONS,
      contentSuggestTitle: type ? type.label + '·猜你想输' : '猜你想输',
      autoTypeHint: '',
    });
  },

  /** 说了「急修」就标紧急；人自己定过就不再自动改 */
  refreshUrgency(content: string) {
    const hit = detectUrgency(content);
    this.setData({
      urgentMatched: hit.matched,
      urgentReasonText: urgencyReason(hit.matched),
      ...(this.urgentTouched ? {} : { urgent: hit.urgent }),
    });
  },

  /** 判错了点一下取消，想标回去再点一下 */
  onToggleUrgent() {
    this.urgentTouched = true;
    this.setData({ urgent: !this.data.urgent });
  },

  onPickUrgency(e: WechatMiniprogram.BaseEvent) {
    this.urgentTouched = true;
    this.setData({ urgent: String(e.currentTarget.dataset.urgent) === '1' });
  },

  onPickContentTag(e: WechatMiniprogram.BaseEvent) {
    const text = String(e.currentTarget.dataset.text || '');
    this.setData({ content: text, 'errors.content': '' });
    this.scheduleDetect(text);
  },

  onContent(e: WechatMiniprogram.Input) {
    this.setData({ content: e.detail.value, 'errors.content': '' });
    this.scheduleDetect(e.detail.value);
  },

  onContactName(e: WechatMiniprogram.Input) {
    this.contactTouched = true;
    this.setData({ contactName: e.detail.value, autoContactHint: '' });
  },

  onPhone(e: WechatMiniprogram.Input) {
    this.phoneTouched = true;
    this.setData({ contactPhone: e.detail.value, 'errors.phone': '', autoContactHint: '' });
  },

  // ---------------- 语音转文字 ----------------

  bindSpeech() {
    if (!speechManager) return;
    hold = createHoldToTalk(speechManager, {
      // 按下 / 松开立刻反映到界面，不等插件回调
      onPressing: (pressing) => this.setData({ pressing }),
    });
    speechManager.onStart = () => {
      this.setData({ recording: true, partial: '' });
      // 首次授权时 touchend 被授权框吃掉，这里替它补 stop（见 createHoldToTalk 注释）
      hold?.started();
    };
    speechManager.onRecognize = (res: { result: string }) => {
      this.setData({ partial: res.result || '' });
    };
    speechManager.onStop = (res: { result: string }) => {
      hold?.ended();
      const text = (res.result || '').trim();
      this.setData({ recording: false, partial: '' });
      if (!text) {
        wx.showToast({ icon: 'none', title: '没听清，再说一次或直接打字' });
        return;
      }
      this.sourceSegments = [...this.sourceSegments, text].slice(-8);
      // 联系人和电话由下面的字段单独接住（autoFillFromText），说的这一段里就别再留着；
      // 地址先留给识别撞库，确认填入地址栏后由 detectAddress 从描述中去掉。
      const contact = extractContact(text);
      const spoken = extractFaultDescription(text, {
        phoneText: contact.phoneText,
        nameText: contact.nameText,
      });
      // 追加而不是覆盖，允许说好几段；认联系人要用原话（剥过的里面已经没有电话了）
      const next = this.data.content ? this.data.content + spoken : spoken;
      this.setData({ content: next, 'errors.content': '' });
      this.autoFillFromText(text);
      this.scheduleDetect(next);
    };
    speechManager.onError = (err: { msg?: string; retcode?: number }) => {
      hold?.ended();
      this.setData({ recording: false, partial: '' });
      // 云端识别，网差必失败：先探网络，网差就明说，别让人以为自己没说清
      speechErrorTip(err).then((title) => wx.showToast({ icon: 'none', title, duration: 3000 }));
    };
  },

  onSpeechStart() {
    hold?.press();
  },

  /** 按住时手指微动不算翻页：WXML 上用 catchtouchmove 截住，页面不滚就不会派 touchcancel 把这一段作废 */
  onHoldMove() {},

  /** touchend 和 touchcancel 都指到这里：手指滑出按钮、被来电打断也要收尾 */
  onSpeechEnd() {
    hold?.release();
  },

  // ---------------- 附件 ----------------

  async onChooseMedia() {
    if (this.data.uploading || this.data.submitting) return;
    this.setData({ uploading: true });
    let loading = false;
    try {
      const files = await chooseRepairMedia(this.data.attachments);
      if (!files.length) return;
      wx.showLoading({ title: '处理中…', mask: true });
      loading = true;
      for (const file of files) {
        const [item] = await upload.uploadTempFiles([file.tempFilePath]);
        if (!item?.publicUrl) throw new Error('上传失败，请重试');
        const mediaPosters = { ...this.data.mediaPosters };
        if (file.isVideo && file.thumbTempFilePath) mediaPosters[item.publicUrl] = file.thumbTempFilePath;
        this.setData({ attachments: [...this.data.attachments, item.publicUrl], mediaPosters });
      }
    } catch (err: any) {
      wx.showToast({ icon: 'none', title: err?.message || '附件处理失败，请重试' });
    } finally {
      if (loading) wx.hideLoading();
      this.setData({ uploading: false });
    }
  },

  onRemoveMedia(e: WechatMiniprogram.CustomEvent<{index: number}>) {
    if (this.data.uploading || this.data.submitting) return;
    const index = e.detail.index;
    this.setData({ attachments: this.data.attachments.filter((_, i) => i !== index) });
  },

  // ---------------- 提交 ----------------

  /**
   * 原型里的“下一步：确认信息”不是直接提交：先做完整校验，再把关键内容
   * 用大字号确认框摆给用户，避免年纪大的办公室人员误点后无法返回修改。
   */
  toggleSuggestions() { this.setData({ showSuggestions: !this.data.showSuggestions }); },
  openTypes() {
    this.setData({
      panelMode: 'type',
      typeHints: this.types.map((t: PublicRepairType) => (t.configuredKeywords?.length ? t.configuredKeywords : t.keywords || []).slice(0, 4).join('、')),
    });
  },
  pickFromPanel(e: WechatMiniprogram.CustomEvent<{value: number}>) {
    if (!this.data.typeLabels[e.detail.value]) return;
    this.onPickType({detail: {value: String(e.detail.value)}} as WechatMiniprogram.PickerChange);
    this.closePanel();
  },
  restoreType() {
    this.typePickedByUser = false;
    this.predictedType = '';
    this.setData({typeIndex: -1, autoTypeHint: ''});
    this.autoFillFromText(this.data.content);
    this.closePanel();
  },
  closePanel() {
    if (this.data.panelMode) this.setData({ panelMode: '' });
  },
  onReview() { return this.submitRepair(false); },
  onSubmit() { return this.submitRepair(true); },

  async submitRepair(confirmed: boolean) {
    if (this.data.submitting || this.data.uploading) return;
    const { communityId, typeIndex, content, contactPhone, detected } = this.data;
    const errors = {
      place: communityId || detected?.matched ? '' : '请先选择报修位置',
      type: typeIndex < 0 ? '请选择报修类型' : '',
      content: content.trim().length >= 2 ? '' : '请至少填写 2 个字描述问题',
      phone: contactPhone && !PHONE_RE.test(contactPhone) ? '请填写正确的手机号' : '',
    };
    this.setData({ errors });
    if (errors.place || errors.type || errors.content || errors.phone) {
      this.closePanel();
      const first = errors.place ? 'place' : errors.content ? 'content' : errors.type ? 'type' : 'phone';
      wx.pageScrollTo({ selector: '#intake-' + first, duration: 180, offsetTop: -90 });
      return;
    }

    // 描述里识别到了地址就按识别结果提交（id 和文案一起换）；否则用地址簿选的
    const ids = detected?.matched
      ? { buildingId: detected.buildingId ?? undefined, houseId: detected.houseId ?? undefined }
      : { buildingId: this.data.buildingId ?? undefined, houseId: this.data.houseId ?? undefined };
    const addressText = detected?.matched
      ? composeDetectedAddress(detected, this.data.spotText)
      : [this.data.placeText, this.data.spotText.trim()].filter(Boolean).join(' ');

    const reviewRows = [
      {label: '报修位置', value: addressText},
      {label: '问题描述', value: stripAddress(content, detected?.matched ? detected.matchedRaw || detected.matchedText : undefined)},
      {label: '报修类型', value: this.data.typeOptions[typeIndex].label},
      {label: '紧急程度', value: this.data.urgent ? '紧急' : '普通'},
      {label: '联系信息', value: [this.data.contactName, contactPhone].filter(Boolean).join(' · ') || '未填写'},
      {label: '现场附件', value: String(this.data.attachments.length) + ' 个'},
    ];
    // 异步识别可能在核对期间返回。信息变化时更新面板，再由用户确认。
    if (!confirmed || JSON.stringify(reviewRows) !== JSON.stringify(this.data.reviewRows)) {
      this.setData({ panelMode: 'review', reviewRows });
      if (confirmed) wx.showToast({ icon: 'none', title: '识别结果有更新，请重新核对' });
      return;
    }
    this.closePanel();
    this.setData({ submitting: true });
    try {
      const resp = await repairs.create({
        entryMode: 'form',
        communityId: detected?.matched ? detected.communityId! : (communityId as number),
        ...ids,
        addressText,
        contactName: this.data.contactName.trim() || undefined,
        contactPhone: contactPhone || undefined,
        repairType: this.data.typeOptions[typeIndex].value,
        // 把「系统当初判的是什么」一并带上：和最终选的不一致时，
        // 后端记一条负样本，下次这个词就不会再往错的类型上撞
        predictedRepairType: this.predictedType || undefined,
        originalContent: this.handoffRaw || this.sourceSegments.join('；') || content,
        aiAssist: repairs.buildRepairAiAssist(
          this.handoffRaw || this.sourceSegments.join('；') || content,
          detected,
        ),
        // 说了「急修」就按紧急提交；人点掉了就是 false —— 端上传什么服务端认什么
        urgent: this.data.urgent,
        // 地址确认后已从描述框移除；提交时再清理一次作为兜底。
        // 用 matchedRaw（原话里的那一整段，含小区名），不是归一化的 matchedText ——
        // 后者剥完会剩个「枫桦景苑」在描述开头（2026-08-31 实际现象）。
        // 只说地址时留空，由表单校验要求补充故障。
        // 逐字剥掉已确认的地址，保留设备编号与故障现象。AI 的概括只做分类辅助，
        // 不能覆盖用户原话（“11号显示屏图像卡顿”不能变成“显示屏坏”）。
        content: stripAddress(content, detected?.matched ? detected.matchedRaw || detected.matchedText : undefined),
        attachments: this.data.attachments,
      });
      wx.showToast({ title: '报修已提交' });
      setTimeout(() => {
        wx.redirectTo({ url: '/pages/order-detail/order-detail?id=' + resp.workOrder.id });
      }, 600);
    } catch (e: any) {
      wx.showToast({ icon: 'none', title: e?.message || '提交失败' });
    } finally {
      this.setData({ submitting: false });
    }
  },
});
