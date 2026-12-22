import { repairs, upload } from '@pms/api-client';
import type { ParsedRepairAddress, PublicRepairType } from '@pms/api-client/src/endpoints/repairs';
import { chooseRepairMedia, createHoldToTalk, speechErrorTip, type HoldToTalk } from '@pms/miniapp-ui';
import {
  classifyRepairType,
  detectUrgency,
  extractContact,
  extractFaultDescription,
  formatReporterRoomLabel,
  urgencyReason,
} from '@pms/shared-types';
import { composeDetectedAddress, detectRepairAddress } from '../../utils/address-detect';
import { goBack, swipeBackHandlers } from '../../utils/navigation';
import { customNavLayout } from '../../utils/custom-nav';
import { saveRepairFormHandoff, consumeRepairFormHandoff, type RepairFormHandoff } from '../../utils/repair-form-handoff';

/**
 * 语音报修（员工端，2026-09-04 前叫「AI随手拍报修」）：拍一张 / 录 15 秒 + 按住说一句话，说完就能提交。
 *
 * 和「我要报修」的分工：
 *   这里    = 现场巡查看到问题，手上不方便填表 —— 只做三件事（拍、说、提交），
 *             地址/类型/联系人/电话全部从那句话里认，认出来的才显示一行，认不出的才展开输入；
 *   我要报修 = 完整表单，逐项填/改。
 * 两个页面共用同一套识别：classifyRepairType（后台配的关键词，会自学习）、
 * detectRepairAddress（拿描述去撞库里真实的分期/楼栋/房号）、extractContact（人和电话）。
 *
 * 语音走微信官方「同声传译」插件，只支持普通话；插件没装时隐藏语音按钮，打字照常可用。
 */
let speechPlugin: any = null;
let speechManager: any = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  speechPlugin = requirePlugin('WechatSI');
  speechManager = speechPlugin.getRecordRecognitionManager();
} catch {
  speechPlugin = null;
  speechManager = null;
}

const VOICE_EXAMPLE = '枫桦景苑二期2号802室，门铃开不了楼下门，联系王阿姨，13800000000。';

/** 按住说话的按压状态机，bindSpeech() 里创建；插件不可用时一直是 null */
let hold: HoldToTalk | null = null;

/** 识别出来的一行：认出来了才显示，认不出就不占地方 */
interface FoundRow {
  key: string;
  label: string;
  value: string;
}

Page({
  data: {
    panelMode: '',
    wave: [18,32,58,26,54,86,38,68,114,62,88,42,68,34,54,28,16],
    reviewRows: [] as {label: string; value: string}[],
    typeHints: [] as string[],

    /** 自定义导航按胶囊位置排（右侧留白 / 顶边 / 高度），见 utils/custom-nav.ts */
    nav: { padRight: 0, top: 0, height: 0 },
    content: '',
    /** 剥掉地址/联系人/电话/语气词之后的故障描述 —— 提交的是它，不是整句原话 */
    description: '',
    /** 语音识别的实时中间结果，让人知道在听 */
    partial: '',
    recording: false,
    /**
     * 手指按着（还没等到插件的 onStart）。按下就变色靠它 ——
     * 只看 recording 的话，起录音器那几百毫秒界面一点动静都没有，
     * 人以为没按上就松手，这一段白说（2026-09-14 反馈「按了没反应」）。
     */
    pressing: false,
    hasSpeech: !!speechManager,

    attachments: [] as string[],
    mediaPosters: {} as Record<string, string>,
    uploading: false,

    /** 认出来的四项，用于「已认出」那张卡 */
    found: [] as FoundRow[],
    /** 一样都没认出来时才展开手填 */
    needManual: false,
    /** 认出来的地址（撞过库的，带 id） */
    detected: null as ParsedRepairAddress | null,
    typeLabel: '',
    contactName: '',
    contactPhone: '',
    /** 点位 + 设备编号，如“监控室11号显示屏”。 */
    specificLocation: '',
    /**
     * 说了「急修 / 加急 / 抢修」就把这单标成紧急（判定见 shared-types 的 detectUrgency，
     * 所有报修入口共用一份）。认出来才显示那一行，点一下取消、再点标回来 ——
     * 认错了必须能改，改完提交的字段跟着走。
     */
    urgent: false,
    urgentMatched: '',
    urgentReasonText: '',

    submitting: false,
    errorMsg: '',
  },

  /** 后台配的报修类型（带关键词），用于自动判定 */
  types: [] as PublicRepairType[],
  /** 端上判出来的类型，提交时带上：和最终落库的不一致就是一条负样本 */
  predictedType: '',
  /** 人自己点过「紧急」那一行之后，就别再被自动判定覆盖 */
  urgentTouched: false,
  /**
   * 按住说话说了哪几段，按顺序排。第二段起要请服务端归纳成一句
   * （后面说的往往是改口，见 appendSpeech）。自己动手改过字就从改完的那句重新起算。
   */
  segments: [] as string[],
  /** 同声传译逐段返回的原文，地址正名/AI 合并都不能覆盖；随工单留档用于追溯。 */
  originalSpeechSegments: [] as string[],
  /** 第几次归纳。回来时对不上就说明人又说了一段或自己改了字，那一次的结果作废 */
  speechSeq: 0,
  detectTimer: 0,
  exampleAudio: null as WechatMiniprogram.InnerAudioContext | null,

  formDraft: null as RepairFormHandoff | null,
  onLoad(q: Record<string, string>) {
    this.setData({ nav: customNavLayout() });
    this.bindSpeech();
    const draft = q?.handoff === '1' ? consumeRepairFormHandoff() : null;
    if (draft) {
      this.formDraft = draft;
      this.predictedType = draft.repairType;
      this.urgentTouched = !!draft.manualUrgent;
      this.segments = draft.content ? [draft.content] : [];
      this.originalSpeechSegments = draft.sourceText ? [draft.sourceText] : [];
      this.setData({ content: draft.content, description: draft.content, detected: draft.detected,
        contactName: draft.contactName, contactPhone: draft.contactPhone, urgent: draft.urgent,
        attachments: draft.attachments, mediaPosters: draft.mediaPosters || {}, typeLabel: draft.typeLabel || '' });
      this.refreshFound();
      this.setData({ description: draft.content, specificLocation: draft.specificLocation });
    }
    this.loadTypes();
  },

  onUnload() {
    if (this.detectTimer) clearTimeout(this.detectTimer);
    this.exampleAudio?.destroy();
    this.exampleAudio = null;
  },

  // 退无可退时回 tab 页 + 左边缘右滑返回，见 utils/navigation.ts
  onBack() {
    if (this.data.panelMode) return this.closePanel();
    goBack();
  },
  ...swipeBackHandlers(),

  onHelp() {
    wx.showModal({
      title: '怎样说最容易识别',
      content: '按住页面下方绿色的「按住说话」按钮，依次说清：在哪里、什么坏了、联系谁。说完松手，系统会立即整理成报修单。',
      showCancel: false,
      confirmText: '知道了',
    });
  },

  onPlayExample() {
    if (!speechPlugin?.textToSpeech) {
      wx.showModal({ title: '示范句', content: VOICE_EXAMPLE, showCancel: false, confirmText: '知道了' });
      return;
    }
    wx.showLoading({ title: '正在播放…' });
    speechPlugin.textToSpeech({
      lang: 'zh_CN',
      tts: true,
      content: VOICE_EXAMPLE,
      success: (res: { filename?: string }) => {
        if (!res.filename) return;
        this.exampleAudio?.destroy();
        const audio = wx.createInnerAudioContext();
        audio.src = res.filename;
        audio.onEnded(() => {
          audio.destroy();
          if (this.exampleAudio === audio) this.exampleAudio = null;
        });
        audio.play();
        this.exampleAudio = audio;
      },
      fail: () => wx.showModal({ title: '示范句', content: VOICE_EXAMPLE, showCancel: false, confirmText: '知道了' }),
      complete: () => wx.hideLoading(),
    });
  },

  async loadTypes() {
    try {
      this.types = await repairs.types();
    } catch {
      this.types = [];
    }
  },

  // ---------------- 拍 ----------------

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

  // ---------------- 说 ----------------

  bindSpeech() {
    if (!speechManager) return;
    hold = createHoldToTalk(speechManager, {
      // 按下 / 松开立刻反映到界面，不等插件回调
      onPressing: (pressing) => this.setData({ pressing }),
    });
    speechManager.onStart = () => {
      this.setData({ recording: true, partial: '' });
      // 首次授权时 touchend 被授权框吃掉，这里会替它补 stop（见 createHoldToTalk 注释）
      hold?.started();
    };
    speechManager.onRecognize = (res: { result: string }) => {
      this.setData({ partial: res.result || '' });
    };
    speechManager.onStop = (res: { result: string }) => {
      hold?.ended();
      const text = (res.result || this.data.partial || '').trim();
      this.setData({ recording: false, partial: '' });
      if (!text) return;
      this.appendSpeech(text);
    };
    speechManager.onError = (err: { msg?: string; retcode?: number }) => {
      hold?.ended();
      this.setData({ recording: false, partial: '' });
      speechErrorTip(err).then((tip) => wx.showToast({ icon: 'none', title: tip }));
    };
  },

  onStartRecord() {
    hold?.press();
  },

  /** touchend 和 touchcancel 都指到这里：手指滑出按钮、被来电打断也要收尾 */
  onStopRecord() {
    hold?.release();
  },

  /**
   * 又按了一次说话：先把新的一段接上去（立刻能看见，不丢话），
   * 再请服务端把几段**归纳成一句**。
   *
   * 为什么不能只是拼在后面（2026-09-14 Mike）：第二、三次说的往往是**改口**——
   * 「一期43号大门坏了」→「198弄44号202大门坏了」→「说错了是一期40号大门坏」。
   * 拼起来是一句带三个门牌的话：派单的人不知道去哪儿，地址识别还会撞上最先出现的
   * 那个门牌，恰恰是他不要的那个。
   *
   * 合并在服务端（模型在那边）。合不出来、没配大模型、网络不好 —— 一律保持拼接的结果，
   * 绝不让人白说一遍。
   */
  appendSpeech(text: string) {
    this.originalSpeechSegments = [...this.originalSpeechSegments, text].slice(-8);
    const base = this.data.content.trim();
    const joined = [base, text].filter(Boolean).join('，');
    // 先按老办法显示，慢一点的合并回来再替换：这一步不能等网络
    this.onContentChanged(joined);
    // 框里原来那句（自己打的、或上一次归纳的结果）就是第一段 —— 漏了它，
    // 归纳会把它整段丢掉
    const prior = this.segments.length ? this.segments : base ? [base] : [];
    this.segments = prior.concat(text).slice(-8);
    if (this.segments.length < 2) return;
    const seq = ++this.speechSeq;
    repairs
      .mergeSpeech({ segments: this.segments.slice() })
      .then((res) => {
        // 回来时人可能又说了一段或自己改了字，只认最新那一次
        if (seq !== this.speechSeq || !res?.merged || !res.text) return;
        if (res.text.trim() === this.data.content.trim()) return;
        // 合并结果成为新的起点：下一段接着它改，不用把矛盾的老话再翻一遍
        this.segments = [res.text];
        this.onContentChanged(res.text);
        wx.showToast({ icon: 'none', title: '已按你最后说的整理成一句' });
      })
      .catch(() => undefined);
  },

  /**
   * 按住时手指微动不算翻页。
   * 空实现就够了 —— WXML 上用的是 catchtouchmove，事件被截住、页面就不会滚，
   * 也就不会派 touchcancel 把这一段静默作废（2026-09-14「按了没反应」的另一半原因）。
   */
  onHoldMove() {},

  onInput(e: WechatMiniprogram.Input) {
    // 自己动手改过之后，前面那几段口述作废：以框里这句为准重新起算，
    // 在飞的那次归纳也一并作废，免得它把人刚改的字盖回去
    this.segments = [];
    this.speechSeq += 1;
    this.onContentChanged(e.detail.value);
  },

  // ---------------- 认 ----------------

  onContentChanged(text: string) {
    this.setData({ content: text, errorMsg: '' });

    // 类型和联系人是纯本地正则，每次输入都跟着认
    const hit = this.types.length ? classifyRepairType(text, this.types) : null;
    const contact = extractContact(text);
    const urgency = detectUrgency(text);
    if (!this.formDraft?.manualType) this.predictedType = hit?.repairType || '';
    this.setData({
      typeLabel: this.formDraft?.manualType ? this.data.typeLabel : hit?.label || '',
      contactName: contact.name || this.formDraft?.contactName || '',
      contactPhone: contact.phone || this.formDraft?.contactPhone || '',
      urgentMatched: urgency.matched,
      urgentReasonText: urgencyReason(urgency.matched),
      // 人自己定过紧急就不再自动改
      ...(this.urgentTouched ? {} : { urgent: urgency.urgent }),
    });

    // 地址要问服务端撞库，防抖 400ms
    if (this.detectTimer) clearTimeout(this.detectTimer);
    this.detectTimer = setTimeout(() => this.detectAddress(text), 400) as unknown as number;
    this.refreshFound();
  },

  async detectAddress(text: string) {
    const res = await detectRepairAddress(text);
    // 结果回来时话可能已经变了，只认最新一次
    if (text !== this.data.content) return;
    if (!this.formDraft?.manualType) this.applyAiType(text, res);
    if (!res?.matched && this.formDraft?.detected?.matched) {
      this.setData({ detected: this.formDraft.detected });
      this.refreshFound();
      return;
    }
    // 语音把小区名听成同音字（「枫桦」→「风华」）时，服务端给回正名版本。
    // 只有靠分期/弄这类数字撞上库的才会给 —— 名字是跟着数字改的，不是猜的。
    // 改完的话仍然落在可编辑的框里，人一眼能看出被改了什么、不对就自己改回去。
    if (res?.correctedText && res.correctedText !== text) {
      this.setData({ content: res.correctedText, detected: res });
      wx.showToast({ title: '已按小区名单更正', icon: 'none' });
      this.refreshFound();
      return;
    }
    this.setData({ detected: res });
    this.refreshFound();
  },

  /** 明确关键词优先；本地仅有模糊片段或没命中时，用带项目类型上下文的 AI 结果补判 */
  applyAiType(text: string, res: ParsedRepairAddress | null) {
    const aiType = res?.ai?.repairType;
    if (!aiType) return;
    const local = classifyRepairType(text, this.types);
    const lower = text.toLowerCase();
    const hasExplicitKeyword = !!local?.matched.some((word) => lower.includes(word.toLowerCase()));
    if (local && hasExplicitKeyword && !res?.ai?.sampleMatched) return;
    const type = this.types.find((item) => item.repairType === aiType);
    if (!type) return;
    this.predictedType = type.repairType;
    this.setData({ typeLabel: type.label });
  },

  /** 把认出来的拼成「已认出」那张卡；一样都没认出来才展开手填 */
  refreshFound() {
    const { detected, typeLabel, contactName, contactPhone, content } = this.data;
    // 故障描述 = 整句话剥掉已经认走的地址、联系人、电话，再剥语气词。
    // 「业主张先生报修一期47号大门关不上电话138…」→ 描述只剩「大门关不上」，
    // 不然后台看单的人要在一串人名电话里自己找故障是什么
    const contact = extractContact(content);
    // 故障描述只剥已确认的字段，不采用可能再次带入门牌的 AI 概括。
    const ruleDescription = extractFaultDescription(content, {
      // 用原话里的那一段，不是归一化的 matchedText ——
      // 后者不含小区名，剥完描述里会剩个「枫桦景苑」
      addressText: detected?.matched ? detected.matchedRaw || detected.matchedText : undefined,
      allowEmpty: !!detected?.matched,
      phoneText: contact.phoneText,
      nameText: contact.nameText,
    });
    // 规则只剥已经确认的地址/联系人/电话，一个字都不改。
    // 不能让“11号显示屏图像卡顿”被概括成“显示屏坏”，设备编号和故障现象都会丢。
    const description = ruleDescription;
    const found: FoundRow[] = [];
    // 地址只在真撞上库时才显示：模型给的地址服务端已经拿去撞过一遍了，
    // 撞不上就是 matched=false —— 那种情况下宁可不填，也不能让师傅按一个编出来的门牌去找
    if (detected?.matched) {
      found.push({
        key: 'addr',
        label: '报修地址',
        value: composeDetectedAddress(detected, detected.specificLocation || detected.spotName || ''),
      });
    }
    if (description && description !== content.trim()) {
      found.push({ key: 'desc', label: '故障描述', value: description });
    }
    if (typeLabel) found.push({ key: 'type', label: '报修类型', value: typeLabel });
    /**
     * 联系人：规则没抽到就用模型的（模型被要求「没说人名就留空、绝不拿地址数字充数」）。
     *
     * 两边都没有、但**报了电话**时，用门牌当标识（「278号503室」）而不是留空，
     * 更不能拿登录人的名字去凑 —— 那会变成「叶双 / 别人的号码」这种张冠李戴
     * （2026-09-01 用户反馈）。服务端 resolveContact 是同一条口径。
     */
    const aiName = (detected?.ai?.contactName || '').trim();
    const roomLabel = detected?.matched
      ? formatReporterRoomLabel(detected.buildingText, detected.reporterRoomNo)
      : '';
    // 公区单没说人名时始终用当前房号作联系人标识；不能拿登录人默认名，也不能
    // 只有留了电话才显示房号。换一个报修地址会按本次地址动态生成，不会复制样例里的房号。
    const name = contactName || aiName || (detected?.publicArea ? roomLabel : '');
    if (name) {
      found.push({
        key: 'name',
        label: '联系人',
        value: name === roomLabel ? `${name}（按房号）` : name,
      });
    }
    if (contactPhone) found.push({ key: 'phone', label: '联系电话', value: contactPhone });
    this.setData({
      found,
      description,
      contactName: name,
      specificLocation: detected?.specificLocation || detected?.spotName || '',
      needManual: !!this.data.content.trim() && !detected?.matched,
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

  /** 认错了就整单改到「我要报修」去逐项改，别在这一屏里堆一套表单 */
  onEditInFull() {
    saveRepairFormHandoff({
      content: this.data.description,
      sourceText: this.originalSpeechSegments.join('；') || this.data.content,
      attachments: this.data.attachments, mediaPosters: this.data.mediaPosters,
      manualPlace: !!this.formDraft?.manualPlace && this.data.detected?.addressText === this.formDraft.detected?.addressText,
      manualType: this.formDraft?.manualType, manualUrgent: this.urgentTouched,
      detected: this.data.detected,
      specificLocation: this.data.specificLocation,
      contactName: this.data.contactName,
      contactPhone: this.data.contactPhone,
      repairType: this.predictedType,
      urgent: this.data.urgent,
    });
    wx.redirectTo({ url: '/pages/repair-create/repair-create?handoff=1' });
  },

  // ---------------- 提交 ----------------

  closePanel() {
    if (this.data.panelMode) this.setData({ panelMode: '' });
  },
  onReview() { return this.submitRepair(false); },
  onSubmit() { return this.submitRepair(true); },

  async submitRepair(confirmed: boolean) {
    if (this.data.submitting || this.data.uploading) return;
    const content = this.data.content.trim();
    if (content.length < 5) {
      return this.setData({ errorMsg: '按住说一句话，或直接打字（至少 5 个字）' });
    }
    const { detected } = this.data;
    if (!detected?.matched) {
      return this.setData({
        errorMsg: '这句话里没认出小区房号。说清楚「几期几号几室」再试一次，或点下面改用完整表单',
      });
    }
    if (this.data.description.trim().length < 2) {
      return this.setData({ errorMsg: '地址已识别，请补充具体故障' });
    }

    const reviewRows = [
      {label: '报修位置', value: composeDetectedAddress(detected, this.data.specificLocation)},
      {label: '问题描述', value: this.data.description},
      {label: '报修类型', value: this.data.typeLabel || '提交时自动识别'},
      {label: '紧急程度', value: this.data.urgent ? '紧急' : '普通'},
      {label: '联系信息', value: [this.data.contactName, this.data.contactPhone].filter(Boolean).join(' · ') || '未填写'},
      {label: '现场附件', value: String(this.data.attachments.length) + ' 个'},
    ];
    // 异步识别可能在核对期间返回。信息变化时更新面板，再由用户确认。
    if (!confirmed || JSON.stringify(reviewRows) !== JSON.stringify(this.data.reviewRows)) {
      this.setData({ panelMode: 'review', reviewRows });
      if (confirmed) wx.showToast({ icon: 'none', title: '识别结果有更新，请重新核对' });
      return;
    }
    this.closePanel();
    this.setData({ submitting: true, errorMsg: '' });
    try {
      await repairs.create({
        entryMode: 'quick_ai',
        communityId: detected.communityId!,
        buildingId: detected.buildingId ?? undefined,
        houseId: detected.houseId ?? undefined,
        addressText: composeDetectedAddress(detected, this.data.specificLocation),
        contactName: this.data.contactName || undefined,
        contactPhone: this.data.contactPhone || undefined,
        repairType: this.predictedType || undefined,
        predictedRepairType: this.predictedType || undefined,
        originalContent: this.originalSpeechSegments.join('；') || content,
        aiAssist: repairs.buildRepairAiAssist(
          this.originalSpeechSegments.join('；') || content,
          detected,
        ),
        // 说了「急修」就按紧急提交；人点掉了就是 false —— 端上传什么服务端认什么
        urgent: this.data.urgent,
        // 提交已经展示并校验过的故障描述。
        content: this.data.description,
        attachments: this.data.attachments,
      });
      wx.showToast({ title: '已提交' });
      setTimeout(() => goBack(), 800);
    } catch (e: any) {
      this.setData({ errorMsg: e?.message || '提交失败' });
    } finally {
      this.setData({ submitting: false });
    }
  },
});
