import { wgs84ToGcj02, captureLocationLabel, captureTimeLabel, type MeterCaptureEvidence } from '@pms/shared-types';
import { readPhotoMetadata } from '../../utils/meter-photo-metadata';
import { getMeterLocation } from '../../utils/meter-location';
import { meters, upload } from '@pms/api-client';
import type { MeterOcrResp, MeterRow, ReadingResult } from '@pms/api-client';
import { getSession } from '../../utils/session';
import { fitRoiToFrame, meterCropPlan, frameRoi as computeFrameRoi } from '../../utils/crop';
import { pickReadingCandidate } from '../../utils/meter-crop';
import { renderMeterCrop } from '../../utils/meter-crop-canvas';
import {
  formatMeterTime,
  formatMeterValue,
  meterErrText,
  sanitizeReadingInput,
  readingTextError,
} from '../../utils/meter';

interface LocationInfo {
  latitude?: number;
  longitude?: number;
  accuracy?: number;
}

interface Roi {
  x: number;
  y: number;
  w: number;
  h: number;
}

const DEFAULT_ROI: Roi = { x: 0.08, y: 0.36, w: 0.84, h: 0.16 };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function previewUsage(meter: MeterRow | null, text: string) {
  if (!meter || !text) return { usageText: '', amountText: '' };
  const current = Number(text);
  if (!Number.isFinite(current)) return { usageText: '', amountText: '' };
  const previous = meter.lastReadingValue ?? (meter.initialReading === null ? null : Number(meter.initialReading));
  if (previous === null) return { usageText: '首次抄表，提交后从这次读数起算', amountText: '' };
  let diff = current - previous;
  if (diff < -0.0005) return { usageText: `小于上次读数 ${previous}，请核对`, amountText: '' };
  diff = Math.round(diff * 1000) / 1000;
  const usable = Math.round(diff * Number(meter.multiplier || 1) * 1000) / 1000;
  const usageText = `${usable} ${meter.unit}`;
  const amountText =
    meter.billingEnabled && meter.unitPriceCents > 0 && usable > 0
      ? `¥${((usable * meter.unitPriceCents) / 100).toFixed(2)}`
      : '';
  return { usageText, amountText };
}

// 首帧先按窗口保守估算，渲染后以工具栏和安全区之间的实际空间为准。
function initialCropSize(width: number, height: number) {
  const win = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
  const scale = Math.min((win.windowWidth || 375) / width, (win.windowHeight || 700) * 0.4 / height);
  return { displayWidth: width * scale, displayHeight: height * scale };
}

Page({
  data: {
    id: 0,
    meter: null as MeterRow | null,
    loading: true,
    viewfinder: false,
    torch: false,
    readyToShoot: false,
    shooting: false,
    mode: 'camera' as 'camera' | 'preview' | 'done',
    cropOpen: false,
    frame: { x: 0.1, y: 0.41, w: 0.8, h: 0.18 },
    imgScale: 1,
    imgX: 0,
    imgY: 0,
    imgRotate: 0,
    imgTouched: false,
    imgDirty: false,
    cropCanUse: false,
    manualMode: false,
    photoPath: '',
    photoKey: '',
    recognitionImageKey: '',
    recognitionRoi: null as Roi | null,
    recognitionTransform: null as { scale: number; x: number; y: number; rotate: number } | null,
    photoWidth: 0,
    photoHeight: 0,
    photoDisplayWidth: 0,
    photoDisplayHeight: 0,
    photoRotate: 0,
    rotating: false,
    roi: { ...DEFAULT_ROI } as Roi,
    roiX: 0,
    roiY: 0,
    roiW: 0,
    roiH: 0,
    roiScale: 1,
    roiDirty: false,
    roiTouched: false,
    templateRoi: null as Roi | null,
    autoBoxText: '',
    digitWarning: '',
    readAt: '',
    readAtText: '',
    location: {} as LocationInfo,
    locationText: '拍照后获取现场定位',
    locationStatus: 'idle',
    locationAt: 0,
    photoSource: 'camera' as 'camera' | 'album',
    captureEvidence: null as MeterCaptureEvidence | null,
    photoTakenAtText: '照片拍摄时间未记录',
    captureLocationText: '未获取现场定位',
    recognizedReading: '',
    ocr: null as MeterOcrResp | null,
    recognizing: false,
    uploading: false,
    valueText: '',
    valueError: '',
    valueFocus: false,
    cropValueFocus: false,
    recognitionStatus: '',
    usageText: '',
    amountText: '',
    note: '',
    confirming: false,
    submitting: false,
    error: '',
    result: null as ReadingResult | null,
    resultChargeYuan: '',
    receiptTime: '',
    clientRequestId: '',
    canSubmit: false,
    lastReadingText: '',
    reviewExpanded: false,
    reviewAnchor: '',
    reviewKeyboard: 0,
  },

  async onLoad(options: any) {
    let id = Number(options?.id || 0);
    // 微信扫普通链接二维码会带 q=https%3A...%2Fm%2F1234；小程序码则带 scene=m=xxx。
    const q = options?.q ? decodeURIComponent(String(options.q)) : '';
    const scene = options?.scene ? decodeURIComponent(String(options.scene)) : '';
    const qrMatch = q.match(/\/m\/([A-Za-z0-9]+)/);
    const token = (qrMatch?.[1] || scene.replace(/^m=/i, '')).trim();
    if (!id && !token) {
      wx.showToast({ icon: 'none', title: '缺少仪表编号' });
      setTimeout(() => wx.navigateBack(), 800);
      return;
    }
    this.setData({ clientRequestId: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}` });
    try {
      const session = await getSession(this);
      if (!session.canSeeMeters) {
        wx.showToast({ icon: 'none', title: '没有抄表权限' });
        setTimeout(() => wx.navigateBack(), 900);
        return;
      }
      if (!id && token) {
        const found = await meters.lookup(token);
        if (found.rows.length !== 1) {
          wx.showModal({
            title: '没有找到这块表',
            content: '二维码不在你的数据范围内，或已经失效。请从抄表列表里选择这块表。',
            showCancel: false,
            success: () => wx.navigateBack(),
          });
          return;
        }
        id = found.rows[0].id;
      }
      this.setData({ id });
      const detail = await meters.detail(id);
      if (!session.canSubmitReading || detail.meter.status !== 'active') {
        wx.redirectTo({ url: '/pages/meter-detail/meter-detail?id=' + id });
        return;
      }
      const lastWithRoi = detail.readings.find((item) => item.roi);
      this.setData({
        meter: detail.meter,
        templateRoi: lastWithRoi?.roi ?? null,
        canSubmit: session.canSubmitReading,
        loading: false,
        lastReadingText: detail.meter.lastReadingAt
          ? formatMeterTime(detail.meter.lastReadingAt)
          : '还没有抄表记录',
      });
      wx.setNavigationBarTitle({ title: `${detail.meter.meterTypeLabel}抄表` });
    } catch (e) {
      this.setData({ loading: false, error: meterErrText(e) });
    }

  },

  initLocation(): Promise<boolean> {
    if (this.data.photoSource === 'album') return this.resolvePhotoEvidence(this.data.photoPath, 'album');
    const token = ((this as any).locationToken || 0) + 1;
    (this as any).locationToken = token;
    this.setData({ location: {}, locationAt: 0, locationStatus: 'loading', locationText: '正在获取现场定位…' });
    const pending = getMeterLocation().then((point) => {
      if ((this as any).locationToken !== token) return false;
      const evidence: MeterCaptureEvidence = { ...this.emptyCaptureEvidence('camera'), ...this.data.captureEvidence,
        photoSource:'camera', locationSource:'device', locationStatus:'ready', locationCapturedAt:new Date(point.capturedAt).toISOString() };
      this.setData({ captureEvidence:evidence, captureLocationText:captureLocationLabel(evidence), location: { latitude: point.latitude, longitude: point.longitude, accuracy: point.accuracy },
        locationAt: point.capturedAt, locationStatus: 'ready',
        locationText: `已获取现场定位（${point.accuracy === undefined ? '精度未知' : '精度约 ' + Math.round(point.accuracy) + ' 米'}）` });
      return true;
    }).catch((error) => {
      if ((this as any).locationToken !== token) return false;
      const evidence: MeterCaptureEvidence = { ...this.emptyCaptureEvidence('camera'), ...this.data.captureEvidence, locationSource:'none',locationStatus:'failed',locationCapturedAt:null };
      this.setData({ captureEvidence:evidence, captureLocationText:captureLocationLabel(evidence), location: {}, locationAt: 0, locationStatus: 'failed', locationText: meterErrText(error) });
      return false;
    });
    (this as any).locationPromise = pending;
    return pending;
  },

  emptyCaptureEvidence(source: 'camera' | 'album'): MeterCaptureEvidence {
    return { photoSource:source, locationSource:'none',locationStatus:source==='album'?'missing':'failed',photoTimeSource:'unknown',
      photoTakenAt:null,photoTakenAtIso:null,locationCapturedAt:null,originalLatitude:null,originalLongitude:null };
  },

  resolvePhotoEvidence(path: string, source: 'camera' | 'album'): Promise<boolean> {
    this.setData({ photoSource:source });
    if (source === 'camera') return this.initLocation();
    const token = ((this as any).locationToken || 0) + 1;
    (this as any).locationToken = token;
    this.setData({ location:{},locationAt:0,locationStatus:'loading',locationText:'正在读取照片 GPS 和拍摄时间…',
      captureEvidence:null,photoTakenAtText:'正在读取照片拍摄时间…',captureLocationText:'正在读取照片定位…' });
    const pending = readPhotoMetadata(path).then((metadata) => {
      if ((this as any).locationToken !== token) return false;
      const evidence: MeterCaptureEvidence = { ...this.emptyCaptureEvidence('album'),locationStatus:metadata.status,
        locationSource:metadata.status==='ready'?'photo_exif':'none',photoTimeSource:metadata.photoTakenAt?'exif':'unknown',
        photoTakenAt:metadata.photoTakenAt,photoTakenAtIso:metadata.photoTakenAtIso,
        originalLatitude:metadata.latitude ?? null,originalLongitude:metadata.longitude ?? null };
      const ready=metadata.status==='ready' && metadata.latitude!==undefined && metadata.longitude!==undefined;
      const coordinates=ready?wgs84ToGcj02(metadata.longitude!,metadata.latitude!):null;
      this.setData({ captureEvidence:evidence,captureLocationText:captureLocationLabel(evidence),photoTakenAtText:captureTimeLabel(evidence),
        location:coordinates?{latitude:coordinates[1],longitude:coordinates[0],accuracy:metadata.accuracy}:{},
        locationAt:ready?Date.now():0,locationStatus:metadata.status,
        locationText:ready?'已读取照片 GPS（EXIF），不会使用当前位置':metadata.status==='missing'?'照片无定位':metadata.status==='unsupported'?'照片格式暂不支持读取定位，请选择带定位的原始 JPG、PNG 或 HEIC 照片':'未能读取照片定位，请重试或选择原始照片' });
      return ready;
    }).catch(() => {
      if ((this as any).locationToken !== token) return false;
      const evidence={...this.emptyCaptureEvidence('album'),locationStatus:'unreadable' as const};
      this.setData({captureEvidence:evidence,captureLocationText:captureLocationLabel(evidence),location:{},locationAt:0,
        locationStatus:'unreadable',locationText:'未能读取照片定位，请重试或选择原始照片',photoTakenAtText:'照片拍摄时间未记录'});
      return false;
    });
    (this as any).locationPromise=pending;
    return pending;
  },

  onRetryLocation() { if (this.data.locationStatus !== 'loading' && !this.data.submitting) void this.initLocation(); },
  onLocationSettings() {
    if (this.data.photoSource === 'album') return;
    wx.openSetting({ success: () => { void this.initLocation(); } });
  },
  onViewCaptureLocation() {
    const point = this.data.location;
    if (point.latitude === undefined || point.longitude === undefined) return;
    wx.openLocation({ latitude: point.latitude, longitude: point.longitude, name: this.data.photoSource === 'album' ? '照片记录的位置（EXIF）' : '本次抄表现场位置', scale: 18,
      fail: () => wx.showToast({ icon: 'none', title: '地图打开失败，请重试' }) });
  },
  openViewfinder() {
    if (!wx.createCameraContext) return this.takeSystemPhoto();
    this.cameraTimer = setTimeout(() => this.cameraError(), 15000);
    this.setData({ viewfinder: true, torch: false, readyToShoot: false, shooting: false });
  },
  cameraReady() {
    clearTimeout(this.cameraTimer);
    if (this.data.viewfinder) this.setData({ readyToShoot: true });
  },
  toggleTorch() {
    if (this.data.readyToShoot && !this.data.shooting) this.setData({ torch: !this.data.torch });
  },
  closeViewfinder() {
    if (!this.data.viewfinder) return;
    clearTimeout(this.cameraTimer);
    ++this.cameraSession;
    this.setData({ viewfinder: false, torch: false, readyToShoot: false, shooting: false });
  },
  cameraError() {
    if (!this.data.viewfinder) return;
    this.closeViewfinder();
    wx.showToast({ icon: 'none', title: '相机不可用，请检查权限或改用系统相机' });
  },
  captureMeter() {
    if (!this.data.readyToShoot || this.data.shooting) return;
    const session = ++this.cameraSession;
    this.cameraTimer = setTimeout(() => this.cameraError(), 15000);
    this.setData({ shooting: true });
    const failed = () => {
      if (session === this.cameraSession && this.data.viewfinder) this.cameraError();
    };
    try {
      wx.createCameraContext().takePhoto({
        quality: 'high',
        success: ({ tempImagePath }) => {
          if (session !== this.cameraSession || !this.data.viewfinder) return;
          if (!tempImagePath) return failed();
          this.closeViewfinder();
          this.handlePhoto(tempImagePath, 'camera');
        },
        fail: failed,
      });
    } catch { failed(); }
  },
  cameraTimer: 0 as ReturnType<typeof setTimeout>,
  cameraSession: 0,
  onHide() { this.closeViewfinder(); },
  onUnload() {
    this.closeViewfinder();
    (this as any).photoToken = ((this as any).photoToken || 0) + 1;
    (this as any).locationToken = ((this as any).locationToken || 0) + 1;
    (this as any).cropToken = ((this as any).cropToken || 0) + 1;
  },

  async takeSystemPhoto() {
    try {
      const res = await wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        sourceType: ['camera'],
        sizeType: ['original'],
      });
      const file = res.tempFiles?.[0];
      if (file?.tempFilePath) this.handlePhoto(file.tempFilePath, 'camera');
    } catch (e: any) {
      const msg = String(e?.errMsg || '');
      if (!/cancel/i.test(msg)) {
        wx.showToast({ icon: 'none', title: '相机打开失败，请检查微信相机权限，或从相册选照片' });
      }
    }
  },

  async chooseFromAlbum() {
    try {
      const res = await wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        sourceType: ['album'],
        sizeType: ['original'],
      });
      const file = res.tempFiles?.[0];
      if (file?.tempFilePath) this.handlePhoto(file.tempFilePath, 'album');
    } catch (e: any) {
      const msg = String(e?.errMsg || '');
      if (!/cancel/i.test(msg)) wx.showToast({ icon: 'none', title: '相册打开失败，请重试' });
    }
  },

  handlePhoto(path: string, source: 'camera' | 'album' = 'camera') {
    const token=((this as any).photoToken || 0)+1;
    (this as any).photoToken=token;
    (this as any).cropToken=((this as any).cropToken || 0)+1;
    const now=new Date();
    const evidence: MeterCaptureEvidence = { ...this.emptyCaptureEvidence(source),
      photoTimeSource:source==='camera'?'device':'unknown',photoTakenAt:source==='camera'?formatMeterTime(now):null,
      photoTakenAtIso:source==='camera'?now.toISOString():null };
    this.setData({ photoSource:source,location:{},locationAt:0,readAtText:'',captureEvidence:evidence,
      photoTakenAtText:captureTimeLabel(evidence),captureLocationText:captureLocationLabel(evidence) });
    void this.resolvePhotoEvidence(path,source);
    wx.getImageInfo({
      src: path,
      success: (info) => {
        if ((this as any).photoToken !== token) return;
        const now = new Date();
        const { displayWidth, displayHeight } = initialCropSize(info.width, info.height);
        const roi = this.data.templateRoi || { ...DEFAULT_ROI };
        this.setData(
          {
            mode: 'preview',
            cropOpen: true,
            photoPath: path,
            photoKey: '',
            recognitionImageKey: '',
            recognitionRoi: null,
            recognitionTransform: null,
            photoWidth: info.width,
            photoHeight: info.height,
            photoDisplayWidth: displayWidth,
            photoDisplayHeight: displayHeight,
            imgScale: 1,
            imgX: 0,
            imgY: 0,
            imgRotate: 0,
            imgTouched: false,
            imgDirty: false,
            cropCanUse: false,
            photoRotate: 0,
            rotating: false,
            roi,
            roiDirty: false,
            roiTouched: false,
            autoBoxText: '正在定位读数区域…',
            digitWarning: '',
            readAt: now.toISOString(),
            readAtText: formatMeterTime(now),
            ocr: null,
            valueText: '',
            usageText: '',
            amountText: '',
            error: '',
          },
          () => this.measureCropStage(),
        );
        void this.uploadAndLocate(path);
      },
      fail: () => {
        if ((this as any).photoToken !== token) return;
        const { displayWidth, displayHeight } = initialCropSize(5, 7);
        this.setData(
          {
            mode: 'preview',
            cropOpen: true,
            photoPath: path,
            photoKey: '',
            recognitionImageKey: '',
            recognitionRoi: null,
            recognitionTransform: null,
            photoDisplayWidth: displayWidth,
            photoDisplayHeight: displayHeight,
            imgScale: 1,
            imgX: 0,
            imgY: 0,
            imgRotate: 0,
            imgTouched: false,
            imgDirty: false,
            cropCanUse: false,
            photoRotate: 0,
            rotating: false,
            roi: this.data.templateRoi || { ...DEFAULT_ROI },
            roiDirty: false,
            roiTouched: false,
            readAt: new Date().toISOString(),
          },
          () => this.measureCropStage(),
        );
        void this.uploadAndLocate(path);
      },
    });
  },

  onResize() {
    if (this.data.cropOpen) wx.nextTick(() => this.measureCropStage());
  },

  measureCropStage() {
    const path = this.data.photoPath;
    wx.createSelectorQuery().in(this).select('.crop-stage-wrap').boundingClientRect(rect => {
      if (!rect || !this.data.cropOpen || path !== this.data.photoPath) return;
      this.fitCropStage(rect.width, rect.height);
    }).exec();
  },

  fitCropStage(width: number, height: number) {
    const { photoDisplayWidth, photoDisplayHeight, imgX, imgY } = this.data;
    if (!width || !height || !photoDisplayWidth || !photoDisplayHeight) return;
    // 预览和位移同比缩放，识别仍按原图坐标裁切。
    const scale = Math.min(width / photoDisplayWidth, height / photoDisplayHeight);
    this.setData({
      photoDisplayWidth: photoDisplayWidth * scale,
      photoDisplayHeight: photoDisplayHeight * scale,
      imgX: imgX * scale,
      imgY: imgY * scale,
    }, () => this.syncRoiPx(this.data.roi));
  },

  /** 把归一化 ROI 换成 movable-view 需要的像素坐标 */
  syncRoiPx(roi: Roi) {
    const width = this.data.photoDisplayWidth;
    const height = this.data.photoDisplayHeight;
    if (!width || !height) return;
    // setData 改 x/y 也会触发 movable-view 的 change，不能把自动定位当成“人手拖动”
    (this as any).roiSyncing = true;
    this.setData(
      {
        roiX: Math.round(roi.x * width),
        roiY: Math.round(roi.y * height),
        roiW: Math.max(16, Math.round(roi.w * width)),
        roiH: Math.max(16, Math.round(roi.h * height)),
        roiScale: 1,
      },
      () => {
        setTimeout(() => { (this as any).roiSyncing = false; }, 80);
      },
    );
  },

  /** 固定红框在当前图片变换下对应的原图归一化区域（旋转后取轴对齐外接框） */
  frameRoi(): Roi {
    return computeFrameRoi(
      this.data.frame,
      { scale: this.data.imgScale, x: this.data.imgX, y: this.data.imgY, rotate: this.data.imgRotate },
      this.data.photoDisplayWidth,
      this.data.photoDisplayHeight,
    );
  },

  /** 自动把 OCR 找到的读数区移到固定红框里；用户之后可再缩放/旋转 */
  focusOnRoi(roi: Roi) {
    const next = fitRoiToFrame(
      this.data.frame,
      roi,
      this.data.photoDisplayWidth,
      this.data.photoDisplayHeight,
    );
    if (!next) return;
    this.setData({
      imgScale: next.scale,
      imgX: next.x,
      imgY: next.y,
      imgRotate: next.rotate,
      imgTouched: false,
      imgDirty: false,
    });
  },

  resetView() {
    this.setData({ imgScale: 1, imgX: 0, imgY: 0, imgRotate: 0, imgTouched: true, imgDirty: true });
  },

  /** 表号也是 8 位数字时，绝不能被当成读数；档案表号是唯一可信来源 */
  isMeterNoDigits(digits: string | null | undefined): boolean {
    const known = (this.data.meter?.meterNo || '').replace(/\D/g, '');
    const actual = (digits || '').replace(/\D/g, '');
    return !!known && !!actual && actual === known;
  },

  /** 红框被双指捏合后，实际识别区域要按中心缩放，而不是只改显示大小 */
  effectiveRoi(): Roi {
    const base = this.data.roi;
    const scale = clamp(Number(this.data.roiScale) || 1, 0.5, 3);
    const w = clamp(base.w * scale, 0.03, 1);
    const h = clamp(base.h * scale, 0.02, 1);
    const cx = base.x + base.w / 2;
    const cy = base.y + base.h / 2;
    return {
      x: clamp(cx - w / 2, 0, 1 - w),
      y: clamp(cy - h / 2, 0, 1 - h),
      w,
      h,
    };
  },

  /** 先用整图 OCR 的文字框自动给红框；识别不到就给默认框，让人自己拖 */
  roiFromOcr(result: MeterOcrResp): Roi {
    const boxed = (result.candidates || []).filter(
      (item) =>
        Array.isArray(item.box) &&
        item.box.length >= 4 &&
        !this.isMeterNoDigits(item.digits),
    );
    const expected = this.data.meter
      ? Number(this.data.meter.integerDigits) + Number(this.data.meter.decimalDigits)
      : 0;
    // 同为 8 位时，读数框通常比铭牌上的标准号框高得多；优先选面积最大的那个
    const preferred = boxed
      .filter((item) => !expected || (item.digits || '').length === expected)
      .sort((a, b) => {
        const area = (item: typeof a) => Math.abs((item.box![2] - item.box![0]) * (item.box![3] - item.box![1]));
        return area(b) - area(a);
      })[0] || boxed[0];
    const box = preferred?.box;
    const width = this.data.photoWidth;
    const height = this.data.photoHeight;
    if (!box || !width || !height) return { ...DEFAULT_ROI };
    const padX = 0.02;
    const padY = 0.015;
    const x = clamp(box[0] / width - padX, 0, 0.98);
    const y = clamp(box[1] / height - padY, 0, 0.98);
    const w = clamp((box[2] - box[0]) / width + padX * 2, 0.08, 1 - x);
    const h = clamp((box[3] - box[1]) / height + padY * 2, 0.05, 1 - y);
    return { x, y, w, h };
  },

  async uploadAndLocate(path: string) {
    const token = ((this as any).cropToken || 0) + 1;
    (this as any).cropToken = token;
    this.setData({
      uploading: true,
      recognizing: true,
      manualMode: false,
      error: '',
      autoBoxText: '正在上传全景原图…',
    });
    try {
      const stored = await upload.uploadTempFile(path);
      // 即使用户已点“手动框选”，上传完成的 key 也要留下，手动确认后可再次识别
      if (this.data.photoPath !== path) return;
      this.setData({ photoKey: stored.objectKey, uploading: false });
      if (token !== (this as any).cropToken) return;
      // 全景原图上传只负责留档。用户先把字轮/液晶读数放进红框，再生成识别图。
      this.setData({
        cropCanUse: false,
        recognizing: false,
        imgDirty: true,
        autoBoxText: '单指拖动 · 双指缩放或旋转',
      });
    } catch (e) {
      if (token !== (this as any).cropToken) return;
      this.setData({
        uploading: false,
        recognizing: false,
        autoBoxText: '',
        error: `全景原图上传失败：${meterErrText(e)}。原图还在本机，可以重试或手工输入。`,
      });
    }
  },

  /** 在全图 OCR 的候选里，只取落在红框内的数字；这样保留整图上下文，避免裁图后 OCR 变差 */
  pickCandidate(result: MeterOcrResp): MeterOcrResp['candidates'][number] | null {
    const expected = this.data.meter
      ? Number(this.data.meter.integerDigits) + Number(this.data.meter.decimalDigits)
      : 0;
    return pickReadingCandidate(
      result.candidates || [],
      this.frameRoi(),
      this.data.photoWidth,
      this.data.photoHeight,
      expected,
      this.data.meter?.meterNo || '',
    ) as MeterOcrResp['candidates'][number] | null;
  },

  async recognizeRoi() {
    if (this.data.recognizing) return;
    if (!this.data.photoKey) {
      wx.showToast({ icon: 'none', title: '原图还在上传，请稍候再识别' });
      return;
    }
    const token = ((this as any).cropToken || 0) + 1;
    (this as any).cropToken = token;
    const originalKey = this.data.photoKey;
    const roi = this.frameRoi();
    const transform = { scale: this.data.imgScale, x: this.data.imgX, y: this.data.imgY, rotate: this.data.imgRotate };
    (this as any).gesture = null;
    this.setData({ recognizing: true, ocr: null, error: '', digitWarning: '', recognitionStatus: '正在裁切、扶正红框图片…' });
    let recognitionPath = '';
    try {
      const plan = meterCropPlan(this.data.frame, transform,
        this.data.photoDisplayWidth, this.data.photoDisplayHeight, this.data.photoWidth, this.data.photoHeight);
      recognitionPath = await renderMeterCrop(this, this.data.photoPath, plan, () => token === (this as any).cropToken);
      if (token !== (this as any).cropToken) return;
      this.setData({ recognitionStatus: '正在上传裁切图…' });
      const recognition = await upload.uploadTempFile(recognitionPath);
      if (token !== (this as any).cropToken) return;
      this.setData({ recognitionImageKey: recognition.objectKey, recognitionRoi: roi, recognitionTransform: transform, recognitionStatus: 'AI 正在识别红框读数…' });
      const result = await meters.ocr(this.data.id, {
        imageKey: originalKey,
        recognitionImageKey: recognition.objectKey,
        roi,
      });
      if (token !== (this as any).cropToken) return;
      // 服务端已完成位数、表号、歧义判断，端上不能重新选值或抬高置信度。
      const chosen = result.ok && result.value !== null
        ? result.candidates.find((item) => item.value === result.value && item.digits === result.digits)
        : null;
      const meter = this.data.meter;
      let valueText = this.data.valueText;
      let digitWarning = result.needsReview && result.ok
        ? '识别结果仅供参考，请逐位对照原图核对；不正确可直接修改读数。' : '';
      let error = '';
      let ocr: MeterOcrResp = result;
      if (chosen && chosen.value !== null) {
        ocr = {
          ...result,
          ok: true,
          value: chosen.value,
          digits: chosen.digits,
          confidence: result.confidence,
        };
        if (meter) {
          const expected = Number(meter.integerDigits) + Number(meter.decimalDigits);
          const actual = (chosen.digits || '').length;
          if (actual && actual !== expected) {
            // 位数不一致不把输入框清空：先按档案位数填入识别值并明确警告，
            // 用户能直接看到/修改，不会被“位数不对”卡死。
            valueText = formatMeterValue(chosen.value, meter.integerDigits, meter.decimalDigits);
            digitWarning = `识别到 ${actual} 位数字，档案是 ${meter.integerDigits} 位整数 + ${meter.decimalDigits} 位小数，位数不一致。已按档案位数填入，请对照原图核对后再提交。`;
          } else {
            valueText = formatMeterValue(chosen.value, meter.integerDigits, meter.decimalDigits);
          }
        }
      } else {
        // 识别失败保留已输入的读数。
        ocr = { ...result, ok: false, value: null, digits: null };
        error = result.error || '红框内读数无法确定，请调整画面后重试，或手工输入';
      }
      const preview = previewUsage(meter, valueText);
      this.setData({
        ocr,
        recognizedReading: ocr.ok ? valueText : '',
        valueText,
        usageText: preview.usageText,
        amountText: preview.amountText,
        digitWarning,
        recognizing: false,
        imgDirty: false,
        cropCanUse: !readingTextError(valueText),
        autoBoxText: result.ok ? '查看红框，核对读数和小数点' : '调整画面重试，或手动填写',
        error,
      });
    } catch (e) {
      if (token !== (this as any).cropToken) return;
      this.setData({ error: meterErrText(e) });
    } finally {
      if (recognitionPath) wx.getFileSystemManager().unlink({ filePath: recognitionPath, fail: () => undefined });
      if (token === (this as any).cropToken) {
        this.setData({ recognizing: false });
      }
    }
  },

  /**
   * 右上角手动框选：立刻让当前上传/识别结果失效，停止转圈；
   * 图片回到全景，用户自己拖/缩放/旋转，再点识别。
   */
  onManualSelect() {
    (this as any).cropToken = ((this as any).cropToken || 0) + 1;
    wx.hideLoading();
    this.setData({
      uploading: false,
      recognizing: false,
      manualMode: true,
      ocr: null,
      valueText: '',
      usageText: '',
      amountText: '',
      digitWarning: '',
      cropCanUse: false,
      error: '',
      imgScale: 1,
      imgX: 0,
      imgY: 0,
      imgRotate: 0,
      imgTouched: true,
      imgDirty: true,
      autoBoxText: '单指拖动 · 双指缩放或旋转',
    });
  },

  onPhotoTouchStart(event: any) {
    if (this.data.recognizing) return;
    const touches = event.touches || [];
    if (!touches.length) return;
    if (touches.length >= 2) {
      const midX = (touches[0].clientX + touches[1].clientX) / 2;
      const midY = (touches[0].clientY + touches[1].clientY) / 2;
      (this as any).gesture = {
        mode: 'pinch',
        startDist: Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY),
        startAngle: Math.atan2(touches[1].clientY - touches[0].clientY, touches[1].clientX - touches[0].clientX) * 180 / Math.PI,
        startMidX: midX,
        startMidY: midY,
        startScale: this.data.imgScale,
        startRotate: this.data.imgRotate,
        startX: this.data.imgX,
        startY: this.data.imgY,
      };
    } else {
      (this as any).gesture = {
        mode: 'pan',
        startTouchX: touches[0].clientX,
        startTouchY: touches[0].clientY,
        startX: this.data.imgX,
        startY: this.data.imgY,
      };
    }
  },

  onPhotoTouchMove(event: any) {
    if (this.data.recognizing) return;
    const g = (this as any).gesture;
    const touches = event.touches || [];
    if (!g || !touches.length) return;
    if (touches.length >= 2 && g.mode === 'pinch') {
      const dist = Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
      const angle = Math.atan2(touches[1].clientY - touches[0].clientY, touches[1].clientX - touches[0].clientX) * 180 / Math.PI;
      const midX = (touches[0].clientX + touches[1].clientX) / 2;
      const midY = (touches[0].clientY + touches[1].clientY) / 2;
      let rotate = Number(g.startRotate) + angle - Number(g.startAngle);
      while (rotate > 180) rotate -= 360;
      while (rotate < -180) rotate += 360;
      this.setData({
        imgScale: clamp(Number(g.startScale) * (dist / Math.max(1, g.startDist)), 0.6, 5),
        imgRotate: Math.round(rotate),
        imgX: Number(g.startX) + (midX - Number(g.startMidX)),
        imgY: Number(g.startY) + (midY - Number(g.startMidY)),
        imgTouched: true,
        imgDirty: true,
        cropCanUse: false,
      });
      return;
    }
    if (touches.length === 1 && g.mode === 'pan') {
      this.setData({
        imgX: Number(g.startX) + (touches[0].clientX - Number(g.startTouchX)),
        imgY: Number(g.startY) + (touches[0].clientY - Number(g.startTouchY)),
        imgTouched: true,
        imgDirty: true,
        cropCanUse: false,
      });
    }
  },

  onPhotoTouchEnd() {
    (this as any).gesture = null;
  },

  onResetView() {
    if (this.data.recognizing) return;
    this.setData({ imgScale: 1, imgX: 0, imgY: 0, imgRotate: 0, imgTouched: true, imgDirty: true, cropCanUse: false });
  },

  onUseCropResult() {
    const valueError = readingTextError(this.data.valueText);
    if (valueError) { this.setData({ valueError, cropValueFocus: true }); return; }
    if (this.data.recognizing || this.data.uploading) return;
    this.setData({ cropOpen: false, reviewExpanded: false, reviewAnchor: '', reviewKeyboard: 0, valueError: '', cropValueFocus: false });
  },

  onCancelRecognition() {
    (this as any).cropToken = ((this as any).cropToken || 0) + 1;
    this.setData({ recognizing: false, recognitionStatus: '', autoBoxText: '已取消识别，原图和输入已保留' });
  },

  onRotateStep(event: any) {
    if (this.data.recognizing) return;
    const step = Number(event.currentTarget?.dataset?.step) || 90;
    const imgRotate = ((this.data.imgRotate + step + 540) % 360) - 180;
    this.setData({ imgRotate, imgTouched: true, imgDirty: true, cropCanUse: false, autoBoxText: '请把全部读数放入红框，小数点也要保留' });
  },

  onRetakeCrop() {
    this.setData({ cropOpen: false });
    this.onRetake();
  },

  onRoiChange(event: any) {
    if (this.data.rotating) return;
    if ((this as any).roiSyncing) return;    const width = this.data.photoDisplayWidth;
    const height = this.data.photoDisplayHeight;
    if (!width || !height) return;
    const x = clamp(Number(event.detail?.x) || 0, 0, Math.max(0, width - this.data.roiW));
    const y = clamp(Number(event.detail?.y) || 0, 0, Math.max(0, height - this.data.roiH));
    this.setData({
      roi: {
        x: x / width,
        y: y / height,
        w: this.data.roi.w,
        h: this.data.roi.h,
      },
      roiDirty: true,
      roiTouched: true,
      autoBoxText: '红框已调整，点「识别框内」重新识别',
    });
  },

  onRoiScale(event: any) {
    if (this.data.rotating) return;
    const scale = clamp(Number(event.detail?.scale) || 1, 0.5, 3);
    this.setData({
      roiScale: scale,
      roiDirty: true,
      roiTouched: true,
      autoBoxText: '红框大小已调整，点「识别框内」重新识别',
    });
  },

  onRecognizeRoi() {
    void this.recognizeRoi();
  },

  onRetryRecognize() {
    if (!this.data.photoPath) return;
    if (!this.data.photoKey) {
      void this.uploadAndLocate(this.data.photoPath);
      return;
    }
    void this.recognizeRoi();
  },

  onRetake() {
    (this as any).photoToken = ((this as any).photoToken || 0) + 1;
    (this as any).locationToken = ((this as any).locationToken || 0) + 1;
    (this as any).cropToken = ((this as any).cropToken || 0) + 1;
    this.setData({
      mode: 'camera',
      location: {}, locationAt: 0, locationStatus: 'idle', locationText: '拍照后获取现场定位', photoSource:'camera',captureEvidence:null,photoTakenAtText:'照片拍摄时间未记录',captureLocationText:'未获取现场定位',
      cropOpen: false,
      imgScale: 1,
      imgX: 0,
      imgY: 0,
      imgRotate: 0,
      imgTouched: false,
      imgDirty: false,
      cropCanUse: false,
      photoPath: '',
      photoKey: '',
      recognitionImageKey: '',
      recognitionRoi: null,
      recognitionTransform: null,
      photoDisplayWidth: 0,
      photoDisplayHeight: 0,
      photoRotate: 0,
      rotating: false,
      roi: { ...DEFAULT_ROI },
      roiX: 0,
      roiY: 0,
      roiW: 0,
      roiH: 0,
      roiScale: 1,
      roiDirty: false,
      roiTouched: false,
      autoBoxText: '',
      digitWarning: '',
      ocr: null,
      valueText: '',
      valueError: '',
      valueFocus: false,
      cropValueFocus: false,
      usageText: '',
      amountText: '',
      error: '',
      readAt: '',
      readAtText: '',
    });
  },

  onValueInput(event: any) {
    const valueText = sanitizeReadingInput(event.detail.value);
    const preview = previewUsage(this.data.meter, valueText);
    this.setData({ valueText, valueError: '', valueFocus: false, reviewAnchor: '', usageText: preview.usageText, amountText: preview.amountText });
    return valueText;
  },

  /** 识别结果允许在裁剪页直接手改；改完不必重拍 */
  onCropValueInput(event: any) {
    (this as any).cropToken = ((this as any).cropToken || 0) + 1;
    const valueText = sanitizeReadingInput(event.detail.value);
    const preview = previewUsage(this.data.meter, valueText);
    this.setData({
      valueText,
      usageText: preview.usageText,
      amountText: preview.amountText,
      digitWarning: '',
      valueError: '',
      cropValueFocus: false,
      cropCanUse: !readingTextError(valueText),
      recognizing: false,
      imgDirty: false,
    });
  },

  onNote(event: any) {
    this.setData({ note: event.detail.value });
  },

  onReviewKeyboard(event: WechatMiniprogram.CustomEvent<{ height?: number }>) {
    const height = Number(event.detail.height || 0);
    if (height <= 0) {
      if (event.type === 'keyboardheightchange') this.closeReviewKeyboard();
      return;
    }
    const anchor = event.currentTarget.dataset.anchor;
    this.setData({ reviewKeyboard: height, reviewAnchor: '' }, () => {
      if (this.data.reviewKeyboard === height) this.setData({ reviewAnchor: anchor });
    });
  },

  closeReviewKeyboard() {
    this.setData({ reviewKeyboard: 0, reviewAnchor: '' });
  },

  toggleReviewDetails() {
    this.setData({ reviewExpanded: !this.data.reviewExpanded });
  },

  onPreviewPhoto() {
    if (this.data.photoPath) {
      wx.previewImage({ urls: [this.data.photoPath] });
    }
  },

  async submit() {
    if (this.data.confirming || this.data.submitting || this.data.mode === 'done') return;
    if (!this.data.canSubmit) {
      wx.showToast({ icon: 'none', title: '只有查看权限，不能提交' });
      return;
    }
    if (!this.data.photoKey) {
      wx.showToast({ icon: 'none', title: '请先拍照，原图必须留档' });
      return;
    }
    if (this.data.imgDirty) {
      wx.showToast({ icon: 'none', title: '画面已调整，请先点“识别”' });
      return;
    }
    const valueError = readingTextError(this.data.valueText);
    if (valueError) {
      this.setData({ valueError, valueFocus: true, reviewAnchor: 'review-values' });
      return;
    }
    this.setData({ confirming: true, reviewAnchor: '' });
    try {
      await this.confirmAndSubmit();
    } catch (e) {
      this.setData({ error: meterErrText(e), reviewAnchor: 'review-error' });
    } finally {
      this.setData({ confirming: false });
    }
  },

  async confirmAndSubmit() {
    const input = this.data.valueText;
    const value = Number(input);
    const meter = this.data.meter;
    if (!meter) return;
    const originalPhotoKey=this.data.photoKey;
    if (this.data.locationStatus === 'loading') await (this as any).locationPromise;
    else if (this.data.photoSource==='album') {
      if (!this.data.captureEvidence) await this.resolvePhotoEvidence(this.data.photoPath,'album');
    } else if (!this.data.locationAt || Date.now() - this.data.locationAt > 5 * 60 * 1000) await this.initLocation();
    if (this.data.photoKey !== originalPhotoKey || this.data.valueText !== input) return;
    const hasLocation = this.data.location.latitude !== undefined && this.data.location.longitude !== undefined;
    const warning =
      this.data.ocr?.meterNoMatched === false
        ? '\n注意：识别到的表号与档案不一致，请再核对一次表身编号。'
        : this.data.digitWarning
          ? `\n注意：${this.data.digitWarning}`
          : '';
    const confirm = await wx.showModal({
      title: '确认提交这次抄表？',
      content: `表号 ${meter.meterNo}\n本次读数 ${this.data.valueText} ${meter.unit}\n${
        this.data.usageText ? `预计用量 ${this.data.usageText}\n` : ''
      }${this.data.amountText ? `预计金额 ${this.data.amountText}\n` : ''}${this.data.photoSource==='album'?'抄表登记时间':'拍照时间'} ${this.data.readAtText || formatMeterTime(new Date())}\n${this.data.photoTakenAtText}\n${hasLocation ? this.data.captureLocationText : this.data.photoSource==='album'?'照片无可用定位，本次按无定位提交':'未获取现场定位，本次将标记“无现场定位”'}${warning}`,
      confirmText: hasLocation ? '读数无误' : '仍然提交',
      cancelText: '再核对',
    });
    if (!confirm.confirm || this.data.photoKey !== originalPhotoKey || this.data.valueText !== input) return;
    this.setData({ submitting: true, error: '' });
    try {
      const result = await meters.createReading(this.data.id, {
        readingValue: Math.round(value * 1000) / 1000,
        readAt: this.data.readAt || new Date().toISOString(),
        photoKey: this.data.photoKey,
        photoWidth: this.data.photoWidth || undefined,
        photoHeight: this.data.photoHeight || undefined,
        roi: this.frameRoi(),
        latitude: this.data.location.latitude,
        longitude: this.data.location.longitude,
        accuracy: this.data.location.accuracy,
        note: this.data.note || undefined,
        source: 'photo',
        clientRequestId: this.data.clientRequestId,
        ocr: this.data.ocr
          ? {
              provider: this.data.ocr.provider,
              status: this.data.ocr.ok ? 'success' : 'failed',
              confidence: this.data.ocr.confidence,
              text: this.data.ocr.texts,
              meterNo: this.data.ocr.meterNo || undefined,
              orientation: this.data.ocr.orientation ?? 0,
              raw: { candidates: this.data.ocr.candidates, digits: this.data.ocr.digits, predictedValue: this.data.ocr.value, roi: this.frameRoi(),
                recognitionImageKey: this.data.recognitionImageKey || undefined,
                imageTransform: this.data.recognitionTransform || undefined,
                recognitionRoi: this.data.recognitionRoi || undefined,
                captureEvidence:this.data.captureEvidence,
              },
            }
          : { status: 'skipped' as const, raw:{captureEvidence:this.data.captureEvidence} },
      });
      this.setData({
        submitting: false,
        mode: 'done',
        result,
        receiptTime: result.reading.readAt ? formatMeterTime(result.reading.readAt) : this.data.readAtText,
        resultChargeYuan: result.charge ? (result.charge.receivableCents / 100).toFixed(2) : '',
      });
      wx.vibrateShort({ type: 'light' });
    } catch (e) {
      this.setData({ submitting: false, error: meterErrText(e), reviewAnchor: 'review-error' });
      wx.showToast({ icon: 'none', title: '提交失败，原图和读数都还在' });
    }
  },

  onContinue() {
    const stack = getCurrentPages();
    const index = stack.map(page => page.route).lastIndexOf('pages/meters/meters');
    if (index >= 0 && index < stack.length - 1) {
      wx.navigateBack({ delta: stack.length - 1 - index });
    } else {
      wx.redirectTo({ url: '/pages/meters/meters' });
    }
  },

  onOpenDetail() {
    wx.redirectTo({ url: `/pages/meter-detail/meter-detail?id=${this.data.id}&tab=readings` });
  },
});
