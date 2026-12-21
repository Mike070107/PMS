import { Interval } from '@nestjs/schedule';
import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';

const MINIAPP_API = 'https://apis-pmas.deliyun.cn/apis/app/pmas';
const PARKING_H5_API = 'https://wpma.deliyun.cn/apis/park';
const MINIAPP_VERSION = '3.0';

export type DeliyunParkingStatus = {
  configured: boolean;
  connected: boolean;
  readEnabled: boolean;
  writeEnabled: boolean;
  message: string;
  checkedAt: string | null;
};

export type DeliyunVehicle = {
  remark?: string | null;
  parkingSpace?: string | null;
  id: string;
  plate: string;
  cardNo: string | null;
  carType: string | null;
  cardType: string | null;
  beginDate: string | null;
  endDate: string | null;
  ownerName: string | null;
  ownerPhone: string | null;
  address: string | null;
  cardPoolId: string | null;
  cardPoolName: string | null;
  garageNames: string[];
  civilDefenseAuthorized: boolean;
  poolPeriods: Array<{ name: string | null; beginDate: string | null; endDate: string | null }>;
};

type DeliyunResponse<T = unknown> = { ecode?: number | string; msg?: string; data?: T };
type DeliyunPark = { unitKey?: string; unitName?: string; deviceNum?: number; deviceOnlineNum?: number };
type MiniappSession = {
  token: string;
  expiresAt: number;
  park: Required<Pick<DeliyunPark, 'unitKey' | 'unitName'>> & DeliyunPark;
};

export type DeliyunRenewalResult = {
  vehicleId: string;
  plate: string;
  previousEndDate: string;
  endDate: string;
  verified: true;
};

export type DeliyunCivilDefenseResult = {
  vehicleId: string;
  plate: string;
  authorized: boolean;
  created: boolean;
  verified: true;
  project?: string;
};

/** 德立云只读适配器。密码、协议密钥和会话仅来自进程内存，不写数据库、日志或前端。 */
@Injectable()
export class DeliyunParkingService {
  private cached: { expiresAt: number; value: DeliyunParkingStatus } | null = null;
  private session: MiniappSession | null = null;
  /** 同一账号下其他停车场：复用默认会话的 token，只缓存各场的 unitKey，避免重复登录挤掉旧页会话 */
  private parkSessions = new Map<string, MiniappSession>();

  constructor(private readonly config: ConfigService) {}

  private readonly logger = new Logger(DeliyunParkingService.name);
  private refreshing?: Promise<DeliyunParkingStatus>;
  private signingIn?: Promise<MiniappSession>;

  onApplicationBootstrap() {
    void this.refreshStatus();
  }

  @Interval(60_000)
  async refreshStatus(): Promise<DeliyunParkingStatus> {
    if (!this.refreshing) {
      const started = Date.now();
      this.refreshing = this.probeStatus()
        .catch(() => this.result(true, false, '德立云状态探测失败，等待后台重试'))
        .then(value => {
          const elapsed = Date.now() - started;
          const prior = this.cached?.value;
          this.cached = { expiresAt: Date.now() + 150_000, value };
          if (value.configured && (elapsed >= 2000 || prior?.connected !== value.connected)) {
            this.logger.log(`德立云状态探测 耗时=${elapsed}ms 在线=${value.connected}`);
          }
          return value;
        }).finally(() => { this.refreshing = undefined; });
    }
    return this.refreshing;
  }

  async status(force = false): Promise<DeliyunParkingStatus> {
    if (force) return this.refreshStatus();
    if (this.cached && this.cached.expiresAt > Date.now()) return this.cached.value;
    const configured = this.hasMiniappAccount() ||
      !!(this.value('DELIYUN_ACCESS_KEY_ID') && this.value('DELIYUN_ACCESS_KEY_SECRET'));
    return {
      configured, connected: false, readEnabled: false, writeEnabled: false,
      checkedAt: this.cached?.value.checkedAt ?? null,
      message: !configured ? '尚未配置德立云专用账号' :
        this.cached ? '德立云状态已过期，等待后台刷新' : '正在检查德立云连接',
    };
  }

  private async probeStatus(): Promise<DeliyunParkingStatus> {
    let value: DeliyunParkingStatus;
    if (this.hasMiniappAccount()) {
      const missing = this.missingMiniappProtocolConfig();
      value = missing.length
        ? this.result(true, false, `专用账号已配置，还缺少${missing.join('、')}`)
        : await this.probeMiniapp();
    } else {
      value = await this.legacyAccessKeyStatus();
    }
    return value;
  }

  async movements(plate: string, start: string, end: string) {
    const normalized = normalizePlate(plate || '');
    const midnight = (date: string) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
      const utc = Date.parse(date + 'T00:00:00Z');
      return Number.isFinite(utc) && new Date(utc).toISOString().startsWith(date) ? utc / 1000 - 28800 : NaN;
    };
    const first = midnight(start), last = midnight(end);
    if (!isFullPlate(normalized) || !Number.isFinite(first + last) || last < first || last - first > 30 * 86400)
      throw new BadRequestException('请填写完整车牌和连续 31 天以内的日期');
    const session = await this.ensureMiniappSession();
    const kinds = ['entry', 'exit', 'charge'] as const;
    const routes = { entry: '/pma/record/findCardInLog', exit: '/pma/record/findCardOutLog', charge: '/pma/record/findCardChargeLog' } as const;
    try {
      const groups = await Promise.all(kinds.map(async kind => {
        const response = await this.h5Get<Record<string, unknown>[]>(routes[kind], {
          unitKey: session.park.unitKey, plateNum: normalized, pageNum: '1', pageSize: '50',
          [kind === 'exit' ? 'outBeginTime' : 'beginTime']: String(first),
          [kind === 'exit' ? 'outEndTime' : 'endTime']: String(last + 86399),
        }, session.token);
        this.assertSuccess(response, '德立云记录查询失败');
        if (response.data != null && !Array.isArray(response.data)) throw new Error('unexpected response');
        return (response.data || []).filter(row => normalizePlate(stringValue(row.plateNum)) === normalized).map(row => ({
          kind, inTime: nullableString(row.inTime), outTime: nullableString(row.outTime),
          channel: nullableString(row.channelName), amount: kind === 'charge' && row.money != null && String(row.money).trim() !== '' && Number.isFinite(Number(row.money)) ? Number(row.money) : null,
        }));
      }));
      return groups.flat().sort((a,b) => (b.outTime || b.inTime || '').localeCompare(a.outTime || a.inTime || ''));
    } catch (error) {
      this.invalidateSessionOnAuthFailure(error);
      throw new ServiceUnavailableException('德立云进出或收费记录未能读取，请重试');
    }
  }

  async findVehiclesByPlate(plate: string, parkName?: string): Promise<{ project: string; rows: DeliyunVehicle[] }> {
    const normalized = normalizePlate(plate);
    if (!isFullPlate(normalized)) throw new BadRequestException('请输入完整车牌后再查询德立云');
    if (!this.hasMiniappAccount() || this.missingMiniappProtocolConfig().length) {
      throw new ServiceUnavailableException('德立云专用账号连接尚未配置完整');
    }
    try {
      const session = await this.ensureMiniappSession(parkName);
      const response = await this.h5Get<Array<Record<string, unknown>>>('/pma/card/findParkCards', {
        unitKey: session.park.unitKey,
        pageNum: '1',
        pageSize: '50',
        plateNum: normalized,
      }, session.token);
      this.assertSuccess(response, '德立云车辆查询失败');
      const rows = Array.isArray(response.data) ? response.data : [];
      const matched = rows.map(mapDeliyunVehicle).filter((row) => normalizePlate(row.plate) === normalized);
      const enriched = await Promise.all(matched.map((row) => this.enrichVehicle(row, session, normalized)));
      return {
        project: session.park.unitName,
        rows: enriched,
      };
    } catch (error) {
      this.invalidateSessionOnAuthFailure(error);
      if (error instanceof ServiceUnavailableException || error instanceof BadRequestException) throw error;
      throw new ServiceUnavailableException('德立云车辆查询暂时不可用，请稍后重试');
    }
  }

  /**
   * 按房号查一户在某个德立云停车场登记的车辆（人员名 pname 存的就是完整房号，如 228/53/1401）。
   * 列表接口是否支持 pname 过滤没有文档：先带 pname 查一页，若返回了别的房号说明参数被忽略，
   * 之后这个场改为整场分页读取并缓存 5 分钟，再按房号精确过滤。
   */
  async findVehiclesByRoom(room: string, parkName?: string): Promise<{ project: string; rows: DeliyunVehicle[] }> {
    const want = normalizeRoomKey(room);
    if (!want) throw new BadRequestException('房号不完整，无法查询德立云');
    if (!this.hasMiniappAccount() || this.missingMiniappProtocolConfig().length) {
      throw new ServiceUnavailableException('德立云专用账号连接尚未配置完整');
    }
    try {
      const session = await this.ensureMiniappSession(parkName);
      const unitKey = session.park.unitKey;
      let list: DeliyunVehicle[];
      if (!this.noPnameFilter.has(unitKey)) {
        const response = await this.h5Get<Array<Record<string, unknown>>>('/pma/card/findParkCards', {
          unitKey, pageNum: '1', pageSize: '50', pname: room.trim(),
        }, session.token);
        this.assertSuccess(response, '德立云车辆查询失败');
        list = (Array.isArray(response.data) ? response.data : []).map(mapDeliyunVehicle);
        if (list.some((row) => !roomKeyMatches(row.ownerName || '', room))) {
          this.noPnameFilter.add(unitKey);
          list = await this.allCards(session);
        }
      } else {
        list = await this.allCards(session);
      }
      const matched = list.filter((row) => roomKeyMatches(row.ownerName || '', room)).slice(0, 10);
      const enriched = await Promise.all(matched.map((row) => this.enrichVehicle(row, session, normalizePlate(row.plate))));
      return { project: session.park.unitName, rows: enriched };
    } catch (error) {
      this.invalidateSessionOnAuthFailure(error);
      if (error instanceof ServiceUnavailableException || error instanceof BadRequestException) throw error;
      throw new ServiceUnavailableException('德立云车辆查询暂时不可用，请稍后重试');
    }
  }

  private noPnameFilter = new Set<string>();
  private cardCache = new Map<string, { at: number; rows: DeliyunVehicle[] }>();

  /** 整场车辆列表（只用于按房号过滤），5 分钟缓存；最多读 60 页（3000 辆）防失控 */
  private async allCards(session: MiniappSession): Promise<DeliyunVehicle[]> {
    const key = session.park.unitKey;
    const hit = this.cardCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.rows;
    const rows: DeliyunVehicle[] = [];
    for (let page = 1; page <= 60; page += 1) {
      const response = await this.h5Get<Array<Record<string, unknown>>>('/pma/card/findParkCards', {
        unitKey: key, pageNum: String(page), pageSize: '50',
      }, session.token);
      this.assertSuccess(response, '德立云车辆列表读取失败');
      const data = Array.isArray(response.data) ? response.data : [];
      rows.push(...data.map(mapDeliyunVehicle));
      if (data.length < 50) break;
    }
    this.cardCache.set(key, { at: Date.now(), rows });
    return rows;
  }

  /** 列表接口经常不返 cardNo（PMS 的「地库车位号」），真值和授权车库在 findCard 详情里 */
  private async enrichVehicle(row: DeliyunVehicle, session: MiniappSession, plate: string): Promise<DeliyunVehicle> {
    const detail = await this.vehicleDetail(row.id, session);
    if (normalizePlate(stringValue(detail.plateNum)) !== plate)
      throw new ServiceUnavailableException('德立云车辆详情车牌已变化，请重新查询');
    const authorization = deliyunGarageAuthorization(detail);
    const remark = nullableString(detail.remark);
    const parkingSpace = nullableString(detail.cardNo);
    return this.enrichPoolPeriods({ ...row, ...authorization, remark, cardNo: parkingSpace, parkingSpace }, session);
  }

  async renewVehicle(input: { vehicleId: string; plate: string; previousEndDate: string; endDate: string; customEndDate?: boolean; parkName?: string }): Promise<DeliyunRenewalResult> {
    if (!this.writeEnabled()) throw new ServiceUnavailableException('德立云有效期写入尚未启用');
    const vehicleId = input.vehicleId.trim();
    const plate = normalizePlate(input.plate);
    if (!vehicleId || !isFullPlate(plate) || !isDateOnly(input.previousEndDate) || !isDateOnly(input.endDate))
      throw new BadRequestException('德立云续期参数不完整');
    const session = await this.ensureMiniappSession(input.parkName);
    const detailResponse = await this.h5Post<Record<string, unknown>>('/pma/card/findCard', {
      unitKey: session.park.unitKey, id: vehicleId,
    }, session.token);
    this.assertSuccess(detailResponse, '德立云车辆详情读取失败');
    const detail = detailResponse.data ?? {};
    if (stringValue(detail.id) !== vehicleId || normalizePlate(stringValue(detail.plateNum)) !== plate)
      throw new BadRequestException('德立云车辆已变化，请刷新后重新操作');
    const currentEndDate = dateOnlyFromValue(detail.endDate) || dateOnlyFromEpoch(detail.endTime);
    // 上一次请求可能已经写入成功、只是在回读前中断。重试先认最终状态，
    // 不能因为 previousEndDate 已过时而再次写入或要求操作员重复续期。
    if (currentEndDate === input.endDate)
      return { vehicleId, plate, previousEndDate: input.previousEndDate, endDate: input.endDate, verified: true };
    if (currentEndDate !== input.previousEndDate)
      throw new BadRequestException(`德立云当前到期日已变为 ${currentEndDate || '未记录'}，请刷新后重新操作`);
    await this.updateValidity(detail, session, vehicleId, input.endDate);
    return { vehicleId, plate, previousEndDate: input.previousEndDate, endDate: input.endDate, verified: true };
  }

  private async updateValidity(detail: Record<string, unknown>, session: MiniappSession, vehicleId: string, endDate: string) {
    if (deliyunRelationId(detail.cardPoolId) || numberValue(detail.cardTypeId) === 7)
      throw new BadRequestException('车位池车辆的有效期属于关联车位，暂不允许从车辆续期入口修改');

    const payload = buildDeliyunRenewalPayload(detail, session.park.unitKey, vehicleId, endDate);
    const updateResponse = await this.h5Post('/pma/card/saveCycpayBatch', payload, session.token);
    this.assertSuccess(updateResponse, '德立云有效期更新失败');

    // 写后直接读详情：到期日一致，且其他原字段都没有变化，才能完成。
    const verified = await this.vehicleDetail(vehicleId, session);
    const verifiedEndDate = dateOnlyFromValue(verified.endDate) || dateOnlyFromEpoch(verified.endTime);
    const preserved = ['plateNum', 'cardNo', 'pgIds', 'cardTypeId', 'carTypeId', 'peopleId', 'cprtId', 'poolId', 'money', 'beginTime', 'remark'];
    const changed = preserved.filter((key) => comparableDeliyunValue(verified[key]) !== comparableDeliyunValue(detail[key]));
    if (verifiedEndDate !== endDate || changed.length)
      throw new ServiceUnavailableException('德立云已接受更新，但回读到期日不一致；请刷新核对，暂勿重复提交');
    return verified;
  }

  async changePlate(input: { vehicleId: string; plate: string; newPlate: string; originalSpace?: string },
    beforeWrite?: (expected: Record<string, unknown>) => Promise<void>) {
    if (!this.writeEnabled()) throw new ServiceUnavailableException('德立云写入尚未启用');
    const plate = normalizePlate(input.plate), newPlate = normalizePlate(input.newPlate);
    if (!input.vehicleId.trim() || !isFullPlate(plate) || !isFullPlate(newPlate) || plate === newPlate)
      throw new BadRequestException('请填写不同于原车牌的完整新车牌');
    const session = await this.ensureMiniappSession('枫桦景苑');
    const detail = await this.vehicleDetail(input.vehicleId, session);
    // 结果未知后的重试先查原车辆，已经换号则不再重复写。
    const currentPlate = normalizePlate(stringValue(detail.plateNum));
    const space = nullableString(detail.cardNo) || input.originalSpace;
    if (currentPlate === newPlate && (!space || nullableString(detail.cardNo) === space)) {
      return this.verifyPlateChange(input, {cardNo:space || null});
    }
    if (currentPlate !== plate && currentPlate !== newPlate) throw new BadRequestException('人防车辆已变化，请刷新后重新操作');
    if (currentPlate !== newPlate && (await this.findVehiclesByPlate(newPlate, '枫桦景苑')).rows.length)
      throw new BadRequestException('新车牌已在人防车库登记，不能覆盖');
    const payload = buildDeliyunPlateChangePayload(detail, session.park.unitKey, input.vehicleId, newPlate);
    if (space) payload.cardNo = space;
    const fields = ['pgIds', 'cardTypeId', 'carTypeId', 'peopleId', 'cprtId', 'cardGroupId', 'poolId', 'money', 'beginTime', 'endTime', 'remark'];
    const expected = Object.fromEntries(fields.map(key => [key, detail[key] ?? null]));
    expected.cardNo = space || null;
    await beforeWrite?.(expected);
    const response = await this.h5Post('/pma/card/updateCard', payload, session.token);
    this.assertSuccess(response, '人防车牌更新失败');
    return this.verifyPlateChange(input, expected);
  }

  async verifyPlateChange(input: { vehicleId: string; plate: string; newPlate: string }, expected: Record<string, unknown>) {
    const {plate, newPlate} = input;
    const session = await this.ensureMiniappSession('枫桦景苑');
    const verified = await this.vehicleDetail(input.vehicleId, session);
    const differences = Object.keys(expected).filter(key => comparableDeliyunValue(verified[key]) !== comparableDeliyunValue(expected[key]));
    if (normalizePlate(stringValue(verified.plateNum)) !== normalizePlate(newPlate) || differences.length)
      throw new ServiceUnavailableException('人防回读不一致：当前车牌 ' + stringValue(verified.plateNum) +
        '，预期 ' + newPlate + '，车位 ' + (nullableString(verified.cardNo) || '未登记') +
        (differences.length ? '，差异字段 ' + differences.join('、') : ''));
    if ((await this.findVehiclesByPlate(plate, '枫桦景苑')).rows.some(row => row.id === input.vehicleId))
      throw new ServiceUnavailableException('人防旧车牌仍可查到，请刷新核对');
    return { vehicleId: input.vehicleId, plate, newPlate, verified: true,
      project: session.park.unitName, spaceNumber: nullableString(verified.cardNo) };
  }

  async setCivilDefenseAuthorization(input: {
    plate: string;
    authorized: boolean;
    vehicleId?: string | null;
    beginDate?: string | null;
    endDate?: string | null;
    remark?: string | null;
    ownerRoom?: string | null;
    ownerPhone?: string | null;
    parkingSpace?: string | null;
    createOnly?: boolean;
    preserveLaterExpiry?: boolean;
  }): Promise<DeliyunCivilDefenseResult> {
    if (!this.writeEnabled()) throw new ServiceUnavailableException('德立云车库授权写入尚未启用');
    const plate = normalizePlate(input.plate);
    if (!isFullPlate(plate)) throw new BadRequestException('德立云车库授权需要完整车牌');

    const session = await this.ensureMiniappSession();
    const current = await this.findVehiclesByPlate(plate);
    if (current.rows.length > 1) throw new BadRequestException('德立云存在重复车牌，请先在德立云后台清理');
    const row = current.rows[0];
    if (row && input.createOnly) throw new BadRequestException('该车牌已存在，自动新办禁止覆盖原车辆');
    const expectedVehicleId = input.vehicleId?.trim() || '';
    if (expectedVehicleId && row?.id !== expectedVehicleId)
      throw new BadRequestException('德立云车辆已变化，请刷新后重新操作');

    const garageIds = input.authorized ? await this.requiredGarageIds(session) : [];
    let vehicleId = row?.id || '';
    let updatedPayload: Record<string, unknown> | null = null;
    let created = false;
    let createdPayload: ReturnType<typeof buildDeliyunCreatePayload> | null = null;
    if (row) {
      if (!input.authorized) {
        const response = await this.h5Post('/pma/card/deleteCard', { unitKey: session.park.unitKey, id: row.id }, session.token);
        this.assertSuccess(response, '德立云车辆删除失败');
      } else {
        let detail = await this.vehicleDetail(row.id, session);
        if (normalizePlate(stringValue(detail.plateNum)) !== plate)
          throw new BadRequestException('车牌已变化，请刷新核对');
        if (!input.endDate || !isDateOnly(input.endDate))
          throw new BadRequestException('缺少旧停车库截止日期');
        const currentEnd = dateOnlyFromValue(detail.endDate) || dateOnlyFromEpoch(detail.endTime);
        if (currentEnd !== input.endDate && !(input.preserveLaterExpiry && currentEnd && currentEnd > input.endDate))
          detail = await this.updateValidity(detail, session, row.id, input.endDate);
        const peopleId = await this.ensureOwnerRoom(input.ownerRoom, session, input.ownerPhone);
        const payload = {
          ...buildDeliyunGarageAuthorizationPayload(detail, session.park.unitKey, row.id, '', true),
          pgIds: Array.from(new Set([...stringList(detail.pgIds), ...garageIds])),
          peopleId, money: 0,
          cardNo: input.parkingSpace?.trim() || detail.cardNo || '',
        };
        updatedPayload = payload;
        if (deliyunCreatedVehicleMismatches(detail, payload).length) {
          const response = await this.h5Post('/pma/card/updateCard', payload, session.token);
          this.assertSuccess(response, '德立云车辆授权更新失败');
        }
      }
    } else if (input.authorized) {

      const beginDate = shanghaiDateOnly(new Date());
      const endDate = input.endDate || '';
      if (!isDateOnly(beginDate) || !isDateOnly(endDate) || endDate < beginDate)
        throw new BadRequestException('德立云新建车辆需要有效的开始日和到期日');
      const [cardTypes, carTypes] = await Promise.all([
        this.h5Get<Array<Record<string, unknown>>>('/pma/base/findCardTypeList', { unitKey: session.park.unitKey }, session.token),
        this.h5Get<Array<Record<string, unknown>>>('/pma/base/findCarTypeList', { unitKey: session.park.unitKey }, session.token),
      ]);
      this.assertSuccess(cardTypes, '德立云计费类型读取失败');
      this.assertSuccess(carTypes, '德立云车型读取失败');
      const cardTypeId = findNamedOptionId(cardTypes.data, '月租车') || findNamedOptionId(cardTypes.data, '月票车');
      const carTypeId = findNamedOptionId(carTypes.data, '小型车');
      if (!cardTypeId || !carTypeId) throw new ServiceUnavailableException('德立云缺少月票车或小型车配置，已停止写入');
      const peopleId = await this.ensureOwnerRoom(input.ownerRoom, session, input.ownerPhone);
      const payload = buildDeliyunCreatePayload({
        unitKey: session.park.unitKey,
        plate,
        civilDefenseGarageId: garageIds.join(','),
        cardTypeId,
        carTypeId,
        beginDate,
        endDate,
        remark: input.remark || '',
        peopleId,
        parkingSpace: input.parkingSpace,
      });
      const response = await this.h5Post('/pma/card/addCard', { ...payload, pgIds: garageIds }, session.token);
      this.assertSuccess(response, '德立云人防车辆建档失败');
      createdPayload = payload;
      created = true;
    } else {
      return { vehicleId: '', plate, authorized: false, created: false, verified: true };
    }

    const verified = await this.findVehiclesByPlate(plate);
    if (!input.authorized) {
      if (verified.rows.length) throw new ServiceUnavailableException('德立云已接受删除，但车辆仍存在；请刷新核对，暂勿重复提交');
      return { vehicleId, plate, authorized: false, created: false, verified: true };
    }
    const verifiedRow = verified.rows.length === 1 && (!vehicleId || verified.rows[0].id === vehicleId) ? verified.rows[0] : undefined;
    if (!verifiedRow || verifiedRow.civilDefenseAuthorized !== input.authorized || verifiedRow.ownerName !== input.ownerRoom?.trim())
      throw new ServiceUnavailableException('德立云已接受车库授权操作，但回读结果不一致；请刷新核对，暂勿重复提交');
    if (row && input.parkingSpace?.trim() && verifiedRow.cardNo !== input.parkingSpace.trim())
      throw new ServiceUnavailableException('德立云已接受车位号更新，但卡号回读不一致；请刷新核对，暂勿重复提交');
    vehicleId = verifiedRow.id;
    if (updatedPayload) {
      const detail = await this.vehicleDetail(vehicleId, session);
      const mismatches = deliyunCreatedVehicleMismatches(detail, updatedPayload);
      for (const key of ['cprtId', 'poolId', 'cardGroupId'])
        if (comparableDeliyunValue(detail[key]) !== comparableDeliyunValue(updatedPayload[key])) mismatches.push(key);
      const verifiedEnd = dateOnlyFromValue(detail.endDate) || dateOnlyFromEpoch(detail.endTime);
      if (verifiedEnd !== input.endDate && !(input.preserveLaterExpiry && verifiedEnd && input.endDate && verifiedEnd > input.endDate) && !mismatches.includes('到期日期'))
        mismatches.push('到期日期');
      if (mismatches.length) throw new ServiceUnavailableException('德立云更新后回读不一致：' + mismatches.join('、'));
    }
    if (createdPayload) {
      let detail = await this.vehicleDetail(vehicleId, session);
      let mismatches = deliyunCreatedVehicleMismatches(detail, createdPayload);
      // 生产已证实 addCard 会建档却忽略 cardNo，updateCard.cardNo 才会真正落下“卡号/注册号”。
      // 只对这一个已知差异幂等补写，其它字段仍按原规则报错。
      if (mismatches.length === 1 && mismatches[0] === '车位号' && stringValue(createdPayload.cardNo)) {
        const repairPayload = {
          ...buildDeliyunGarageAuthorizationPayload(detail, session.park.unitKey, vehicleId, '', true),
          pgIds: detail.pgIds,
          cardNo: createdPayload.cardNo,
          remark: detail.remark,
        };
        const repairResponse = await this.h5Post('/pma/card/updateCard', repairPayload, session.token);
        this.assertSuccess(repairResponse, '德立云人防车位号补写失败');
        detail = await this.vehicleDetail(vehicleId, session);
        mismatches = deliyunCreatedVehicleMismatches(detail, createdPayload);
      }
      if (mismatches.length)
        throw new ServiceUnavailableException(`德立云车辆已建档，但以下字段回读不一致：${mismatches.join('、')}；请核对，暂勿重复提交`);
    }
    return { vehicleId, plate, authorized: input.authorized, created, verified: true, project: session.park.unitName };
  }

  private async ensureOwnerRoom(value: string | null | undefined, session: MiniappSession, phone?: string | null): Promise<string> {
    const room = value?.trim() || '';
    if (!/^\d+\/\d+\/\d+$/.test(room)) throw new BadRequestException('德立云所属人员必须为完整房号，例如 228/53/1401');
    const read = async () => {
      const response = await this.h5Get<Array<Record<string, unknown>>>('/pma/card/findPeopleList', { unitKey: session.park.unitKey, pname: room }, session.token);
      this.assertSuccess(response, '德立云所属人员查询失败');
      // 房号精确一致即可复用；重复人员不再阻止车辆授权，也不清理上游人员。
      // 按 ID 固定排序，避免上游列表顺序变化导致不同重试选到不同人员。
      const ids = (Array.isArray(response.data) ? response.data : [])
        .filter(item => stringValue(item.pname).trim() === room)
        .map(item => stringValue(item.id).trim()).filter(Boolean)
        .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
      return ids[0] || '';
    };
    const existing = await read();
    if (existing) return existing;
    if (!phone?.trim()) throw new BadRequestException('新增所属人员缺少停车库或 PMS 业主手机号');
    const response = await this.h5Post('/pma/card/addPeople', { unitKey: session.park.unitKey, name: room, mobile: phone.trim() }, session.token);
    this.assertSuccess(response, '德立云所属人员建档失败');
    const id = await read();
    if (!id) throw new ServiceUnavailableException('德立云人员建档后未能回读，请刷新核对，暂勿重复提交');
    const checked = await this.h5Get<Array<Record<string, unknown>>>('/pma/card/findPeopleList', { unitKey: session.park.unitKey, pname: room }, session.token);
    this.assertSuccess(checked, '所属人员电话回读失败');
    if (!checked.data?.some(p => stringValue(p.id) === id && p.pname === room && stringValue(p.mobile ?? p.pmobile) === phone.trim()))
      throw new ServiceUnavailableException('所属人员已建档，电话尚未核实，请核对原记录');
    return id;
  }

  private async vehicleDetail(vehicleId: string, session: MiniappSession): Promise<Record<string, unknown>> {
    const response = await this.h5Post<Record<string, unknown>>('/pma/card/findCard', {
      unitKey: session.park.unitKey,
      id: vehicleId,
    }, session.token);
    this.assertSuccess(response, '德立云车辆详情读取失败');
    const detail = response.data ?? {};
    if (stringValue(detail.id) !== vehicleId) throw new ServiceUnavailableException('德立云车辆详情与查询结果不一致');
    return detail;
  }

  private async requiredGarageIds(session: MiniappSession): Promise<string[]> {
    const response = await this.h5Get<Array<Record<string, unknown>>>('/pma/base/findParkGarageList', {
      unitKey: session.park.unitKey,
    }, session.token);
    this.assertSuccess(response, '德立云车库列表读取失败');
    return ['二期地面车位', '二期民防车库'].map(name => {
      const matches = response.data?.filter(item => stringValue(item.pgName ?? item.name) === name) ?? [];
      if (matches.length !== 1 || !stringValue(matches[0].id)) throw new ServiceUnavailableException('未能唯一核对车库：' + name);
      return stringValue(matches[0].id);
    });
  }

  private async enrichPoolPeriods(row: DeliyunVehicle, session: MiniappSession): Promise<DeliyunVehicle> {
    if (row.beginDate || row.endDate || !row.cardPoolId) return row;
    const response = await this.h5Get<Array<Record<string, unknown>>>('/pma/card/findCardPoolParks', {
      unitKey: session.park.unitKey,
      cardPoolId: row.cardPoolId,
    }, session.token);
    this.assertSuccess(response, '德立云车位池有效期读取失败');
    const periods = (Array.isArray(response.data) ? response.data : []).map((item) => ({
      name: nullableString(item.parkName ?? item.spaceName ?? item.name ?? item.parkNo),
      beginDate: nullableString(item.beginDate),
      endDate: nullableString(item.endDate),
    }));
    return { ...row, beginDate: periods[0]?.beginDate ?? null, endDate: periods[0]?.endDate ?? null, poolPeriods: periods };
  }

  private async probeMiniapp(): Promise<DeliyunParkingStatus> {
    const start = Date.now();
    let sessionMs = 0, countMs = 0;
    try {
      const session = await this.ensureMiniappSession();
      sessionMs = Date.now() - start;
      const counts = await this.appPost<Record<string, unknown>>('/punit/findParkCount', { unitKey: session.park.unitKey }, session.token);
      countMs = Date.now() - start - sessionMs;
      this.assertSuccess(counts, '德立云项目统计读取失败');
      const sample = await this.h5Get<Array<Record<string, unknown>>>('/pma/card/findParkCards', {
        unitKey: session.park.unitKey,
        pageNum: '1',
        pageSize: '1',
      }, session.token);
      this.assertSuccess(sample, '德立云车辆读取失败');
      const data = counts.data ?? {};
      const cardsNum = numberValue(data.cardsNum);
      const deviceNum = numberValue(data.deviceNum ?? session.park.deviceNum);
      const onlineNum = numberValue(data.deviceOnlineNum ?? session.park.deviceOnlineNum);
      const countsText = [cardsNum === null ? '' : `登记 ${cardsNum} 辆`, deviceNum === null ? '' : `设备 ${onlineNum ?? 0}/${deviceNum} 在线`]
        .filter(Boolean).join('，');
      const capability = this.writeEnabled() ? '车辆查询和有效期续期已连接' : '车辆只读查询已连接';
      return this.result(true, true, `德立云${session.park.unitName}${capability}${countsText ? `（${countsText}）` : ''}`);
    } catch (error) {
      this.invalidateSessionOnAuthFailure(error);
      return this.result(true, false, miniappErrorMessage(error));
    } finally {
      const elapsed = Date.now() - start;
      if (elapsed >= 2000) this.logger.warn(`德立云慢探测 已完成会话=${sessionMs}ms 已完成统计=${countMs}ms 其余=${elapsed-sessionMs-countMs}ms`);
    }
  }

  /** parkName 为空 = 默认项目（DELIYUN_PROJECT_NAME，旧页行为不变）；否则切到同账号下的指定停车场 */
  private async ensureMiniappSession(parkName?: string): Promise<MiniappSession> {
    const base = await this.ensureDefaultMiniappSession();
    const name = (parkName || '').trim();
    if (!name || name === base.park.unitName) return base;
    const cached = this.parkSessions.get(name);
    if (cached && cached.token === base.token && cached.expiresAt > Date.now()) return cached;
    const parks = await this.appPost<DeliyunPark[]>('/punit/parkList', { pageNum: 1, name }, base.token);
    this.assertSuccess(parks, '德立云项目列表读取失败');
    const park = Array.isArray(parks.data) ? parks.data.find((item) => item.unitName === name) : undefined;
    const unitKey = stringValue(park?.unitKey);
    if (!park || !unitKey) throw new BadRequestException(`德立云账号下没有停车场「${name}」`);
    const session: MiniappSession = { token: base.token, expiresAt: base.expiresAt, park: { ...park, unitKey, unitName: name } };
    this.parkSessions.set(name, session);
    return session;
  }

  private async ensureDefaultMiniappSession(): Promise<MiniappSession> {
    if (this.session && this.session.expiresAt > Date.now()) return this.session;
    if (!this.signingIn) {
      this.signingIn = this.loginDefaultSession().finally(() => { this.signingIn = undefined; });
    }
    return this.signingIn;
  }

  private async loginDefaultSession(): Promise<MiniappSession> {
    const login = await this.appPost<Record<string, unknown>>('/user/login', {
      username: this.value('DELIYUN_MINIAPP_USERNAME'),
      password: this.value('DELIYUN_MINIAPP_PASSWORD'),
      vcode: '',
      vcodeid: randomRequestId(),
    }, '');
    this.assertSuccess(login, '德立云账号登录失败');
    const token = stringValue(login.data?.token);
    if (!token) throw new Error('DELIYUN_LOGIN_NO_TOKEN');
    const projectName = this.value('DELIYUN_PROJECT_NAME') || '枫桦景苑';
    const parks = await this.appPost<DeliyunPark[]>('/punit/parkList', { pageNum: 1, name: projectName }, token);
    this.assertSuccess(parks, '德立云项目列表读取失败');
    const park = Array.isArray(parks.data) ? parks.data.find((item) => item.unitName === projectName) : undefined;
    const unitKey = stringValue(park?.unitKey);
    const unitName = stringValue(park?.unitName);
    if (!park || !unitKey || !unitName) throw new Error('DELIYUN_PROJECT_NOT_FOUND');
    this.session = { token, expiresAt: Date.now() + 10 * 60_000, park: { ...park, unitKey, unitName } };
    return this.session;
  }

  private async appPost<T>(path: '/user/login' | '/punit/parkList' | '/punit/findParkCount', payload: Record<string, unknown>, token: string) {
    const data = encryptMiniappData(payload, this.value('DELIYUN_MINIAPP_AES_KEY'), this.value('DELIYUN_MINIAPP_AES_IV'));
    const times = String(Math.floor(Date.now() / 1000));
    const reqid = randomRequestId();
    const sign = miniappSign({ ver: MINIAPP_VERSION, times, reqid, token, data }, this.value('DELIYUN_MINIAPP_SIGN_SECRET'));
    const response = await axios.post<DeliyunResponse<T>>(`${MINIAPP_API}${path}`, new URLSearchParams({ data }), {
      headers: { 'content-type': 'application/x-www-form-urlencoded', ver: MINIAPP_VERSION, times, reqid, token, sign },
      timeout: 10_000,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    if (response.status < 200 || response.status >= 300) throw new Error(`DELIYUN_HTTP_${response.status}`);
    return response.data;
  }

  private async h5Get<T>(path: '/pma/record/findCardInLog' | '/pma/record/findCardOutLog' | '/pma/record/findCardChargeLog' | '/pma/card/findPeopleList' | '/pma/card/findParkCards' | '/pma/card/findCardPoolParks' | '/pma/base/findParkGarageList' | '/pma/base/findCardTypeList' | '/pma/base/findCarTypeList', params: Record<string, string>, token: string) {
    const response = await axios.get<DeliyunResponse<T>>(`${PARKING_H5_API}${path}`, {
      params,
      headers: { Cookie: `pmatoken=${token}` },
      timeout: 10_000,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    if (response.status < 200 || response.status >= 300) throw new Error(`DELIYUN_HTTP_${response.status}`);
    return response.data;
  }

  private async h5Post<T = unknown>(path: '/pma/card/deleteCard' | '/pma/card/addPeople' | '/pma/card/findCard' | '/pma/card/updateCard' | '/pma/card/addCard' | '/pma/card/saveCycpayBatch', payload: Record<string, unknown>, token: string) {
    const body = deliyunFormBody(payload);
    const response = await axios.post<DeliyunResponse<T>>(`${PARKING_H5_API}${path}`, body, {
      headers: { Cookie: `pmatoken=${token}`, 'content-type': 'application/x-www-form-urlencoded' },
      timeout: 10_000,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    if (response.status < 200 || response.status >= 300) throw new Error(`DELIYUN_HTTP_${response.status}`);
    return response.data;
  }

  private assertSuccess(response: DeliyunResponse, prefix: string): void {
    if (String(response?.ecode) === '0') return;
    const code = response?.ecode === undefined ? '' : `_${String(response.ecode)}`;
    const auth = ['2', '3'].includes(String(response?.ecode));
    // 上游 msg 才是业务拒绝原因；不回显完整响应、请求或登录凭据。
    const raw = typeof response?.msg === 'string' ? response.msg.trim() : '';
    const reason = raw
      .replace(/(token|password|passwd|secret|accessKey|authorization|cookie)\s*[:=]\s*[^\s,;，；]+/gi, '$1=[已脱敏]')
      .replace(/\b1[3-9]\d{9}\b/g, '[电话已脱敏]')
      .replace(/[\r\n\t]+/g, ' ').slice(0, 300);
    throw new Error(`${auth ? 'DELIYUN_AUTH' : 'DELIYUN_API'}${code}:${prefix}（代码 ${String(response?.ecode ?? '未知')}）：${reason || '德立云未返回具体原因'}`);
  }

  private invalidateSessionOnAuthFailure(error: unknown) {
    if (error instanceof Error && error.message.startsWith('DELIYUN_AUTH')) { this.session = null; this.parkSessions.clear(); }
  }

  private hasMiniappAccount() {
    return !!(this.value('DELIYUN_MINIAPP_USERNAME') && this.value('DELIYUN_MINIAPP_PASSWORD'));
  }

  private missingMiniappProtocolConfig() {
    return [
      this.validAesValue('DELIYUN_MINIAPP_AES_KEY') ? '' : '小程序 AES Key',
      this.validAesValue('DELIYUN_MINIAPP_AES_IV') ? '' : '小程序 AES IV',
      this.value('DELIYUN_MINIAPP_SIGN_SECRET') ? '' : '小程序签名密钥',
    ].filter(Boolean);
  }

  private validAesValue(name: string) { return Buffer.byteLength(this.value(name), 'utf8') === 16; }

  private async legacyAccessKeyStatus(): Promise<DeliyunParkingStatus> {
    const accessKeyId = this.value('DELIYUN_ACCESS_KEY_ID');
    const accessKeySecret = this.value('DELIYUN_ACCESS_KEY_SECRET');
    const version = this.value('DELIYUN_API_VERSION');
    const commKey = this.value('DELIYUN_COMM_KEY');
    if (!accessKeyId || !accessKeySecret) return this.result(false, false, '尚未配置德立云专用账号');
    if (!version || !commKey) {
      const missing = [!version ? '停车 API 版本号' : '', !commKey ? '停车场 commKey' : ''].filter(Boolean).join('、');
      return this.result(true, false, `AccessKey 已保存，还缺少${missing}`);
    }
    return this.probeLegacyAccessKey(accessKeyId, accessKeySecret, version, commKey);
  }

  private async probeLegacyAccessKey(accessKeyId: string, secret: string, version: string, commKey: string) {
    const unsigned = { accessKeyID: accessKeyId, commKey, data: '{}', timestamp: String(Date.now()), version };
    const body = new URLSearchParams({ ...unsigned, sign: legacyDeliyunSign(unsigned, secret) });
    const baseUrl = this.value('DELIYUN_API_BASE_URL') || 'https://openapi.deliyun.cn';
    try {
      const response = await axios.post<DeliyunResponse>(`${baseUrl.replace(/\/$/, '')}/parking/findPunitInfo`, body, {
        headers: { 'content-type': 'application/x-www-form-urlencoded' }, timeout: 8_000, validateStatus: () => true,
      });
      if (response.status >= 200 && response.status < 300 && String(response.data?.ecode ?? '0') === '0') {
        return this.result(true, true, '德立云人防车库只读查询已连接');
      }
      return this.result(true, false, deliyunErrorMessage(response.status, response.data));
    } catch (error) {
      return this.result(true, false, axios.isAxiosError(error) && error.code === 'ECONNABORTED'
        ? '德立云连接超时，请检查服务器网络或接口白名单'
        : '德立云接口无法访问，请检查服务器网络或接口地址');
    }
  }

  private value(name: string) { return this.config.get<string>(name, '').trim(); }

  private writeEnabled() { return this.value('DELIYUN_WRITE_ENABLED').toLowerCase() === 'true'; }

  private result(configured: boolean, connected: boolean, message: string): DeliyunParkingStatus {
    return { configured, connected, readEnabled: connected, writeEnabled: connected && this.writeEnabled(), message, checkedAt: configured ? new Date().toISOString() : null };
  }
}

export function buildDeliyunRenewalPayload(detail: Record<string, unknown>, unitKey: string, vehicleId: string, endDate: string) {
  if (!isDateOnly(endDate)) throw new Error('DELIYUN_INVALID_END_DATE');
  const beginDate = dateOnlyFromValue(detail.beginDate) || dateOnlyFromEpoch(detail.beginTime);
  if (!beginDate) throw new Error('DELIYUN_INVALID_BEGIN_DATE');
  // 德立云有效期必须走正式“延期缴费”接口；本场景只同步日期，
  // 因此金额、押金固定为 0，不修改其他车辆资料。
  return {
    unitKey,
    isRegistrationAudit: 0,
    overdelayType: 0,
    cardIds: vehicleId,
    payRuleType: 1,
    delayType: 2,
    payMode: 0,
    money: 0,
    deposit: 0,
    beginDate,
    endDate,
    endDateLong: endOfDayEpoch(endDate) * 1000,
    endDateStr: endDate,
    plateNum: detail.plateNum,
  };
}

export function findCivilDefenseGarage(items: unknown): { id: string; name: string } | null {
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = stringValue(row.id);
    const name = stringValue(row.pgName ?? row.name ?? row.tname);
    const normalized = name.replace(/\s/g, '');
    if (id && /二期/.test(normalized) && /(民防|人防)/.test(normalized) && /(车库|车位)/.test(normalized)) return { id, name };
  }
  return null;
}

export function deliyunGarageAuthorization(detail: Record<string, unknown>) {
  const garageNames = stringList(detail.pgNames);
  return {
    garageNames,
    civilDefenseAuthorized: garageNames.includes('二期地面车位') && garageNames.includes('二期民防车库') && stringList(detail.pgIds).length >= 2,
  };
}

export function buildDeliyunGarageAuthorizationPayload(
  detail: Record<string, unknown>,
  unitKey: string,
  vehicleId: string,
  civilDefenseGarageId: string,
  authorized: boolean,
) {
  const current = stringList(detail.pgIds);
  const pgIds = authorized
    ? Array.from(new Set([...current, civilDefenseGarageId]))
    : current.filter((id) => id !== civilDefenseGarageId);
  return {
    unitKey,
    id: vehicleId,
    plateNum: detail.plateNum,
    cardNo: detail.cardNo,
    pgIds: pgIds.join(','),
    cardTypeId: detail.cardTypeId,
    carTypeId: detail.carTypeId,
    peopleId: detail.peopleId,
    cprtId: detail.cprtId,
    cardGroupId: detail.cardGroupId,
    poolId: detail.poolId,
    money: detail.money,
    beginTime: detail.beginTime,
    endTime: detail.endTime,
    remark: detail.remark,
  };
}

export function buildDeliyunPlateChangePayload(detail: Record<string, unknown>, unitKey: string, vehicleId: string, newPlate: string) {
  return { ...buildDeliyunGarageAuthorizationPayload(detail, unitKey, vehicleId, '', false),
    pgIds: detail.pgIds, plateNum: normalizePlate(newPlate) };
}

export function buildDeliyunCreatePayload(input: {
  unitKey: string;
  plate: string;
  civilDefenseGarageId: string;
  cardTypeId: string;
  carTypeId: string;
  beginDate: string;
  endDate: string;
  remark?: string | null;
  peopleId?: string;
  parkingSpace?: string | null;
}) {
  return {
    unitKey: input.unitKey,
    plateNum: normalizePlate(input.plate),
    cardNo: input.parkingSpace?.trim() || '',
    pgIds: input.civilDefenseGarageId,
    cardTypeId: input.cardTypeId,
    carTypeId: input.carTypeId,
    peopleId: input.peopleId || '',
    cprtId: '',
    cardGroupId: '',
    poolId: '',
    money: 0,
    beginTime: startOfDayEpoch(input.beginDate),
    endTime: endOfDayEpoch(input.endDate),
    remark: '来自PMS',
  };
}

/** 可选数字外键未选择时省略，不传空字符串让 Java long 转换失败，也不虚构 ID=0。 */
export function deliyunCreatedVehicleMismatches(detail: Record<string, unknown>, expected: Record<string, unknown>): string[] {
  const labels: Record<string, string> = { plateNum: '车牌', cardNo: '车位号', cardTypeId: '计费类型', carTypeId: '车型', peopleId: '人员关联',
    beginTime: '开始日期', endTime: '到期日期', remark: '备注' };
  const mismatches = Object.keys(labels).filter(key => stringValue(detail[key]) !== stringValue(expected[key])).map(key => labels[key]);
  if (expected.pgIds !== undefined && stringList(detail.pgIds).sort().join(',') !== stringList(expected.pgIds).sort().join(','))
    mismatches.push('授权车库');
  // 已查证 findCard 不提供 money；此入口只提交 0 且不登记收费，不能声称金额已回读。
  if (detail.money !== undefined && detail.money !== null && stringValue(detail.money) !== ''
    && Number(detail.money) !== Number(expected.money)) mismatches.push('金额');
  return mismatches;
}

export function deliyunFormBody(payload: Record<string, unknown>): URLSearchParams {
  const numericFields = new Set(['cprtId', 'cardGroupId', 'poolId', 'peopleId', 'cardTypeId', 'carTypeId', 'money', 'beginTime', 'endTime']);
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      // 德立云官方 H5 使用 jQuery 默认表单序列化，数组是 key[]=a&key[]=b。
      for (const item of value) body.append(`${key}[]`, String(item));
      continue;
    }
    if (numericFields.has(key) && String(value).trim() === '') continue;
    body.set(key, String(value));
  }
  return body;
}

function comparableDeliyunValue(value: unknown) {
  return Array.isArray(value) ? value.map(String).sort().join(',') : stringValue(value);
}

export function endOfDayEpoch(date: string) {
  if (!isDateOnly(date)) throw new Error('DELIYUN_INVALID_DATE');
  return Math.floor(new Date(`${date}T23:59:59+08:00`).getTime() / 1000);
}

export function startOfDayEpoch(date: string) {
  if (!isDateOnly(date)) throw new Error('DELIYUN_INVALID_DATE');
  return Math.floor(new Date(`${date}T00:00:00+08:00`).getTime() / 1000);
}

export function encryptMiniappData(payload: Record<string, unknown>, key: string, iv: string) {
  if (Buffer.byteLength(key, 'utf8') !== 16 || Buffer.byteLength(iv, 'utf8') !== 16) throw new Error('DELIYUN_CRYPTO_CONFIG');
  const cipher = createCipheriv('aes-128-cbc', Buffer.from(key, 'utf8'), Buffer.from(iv, 'utf8'));
  return Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]).toString('base64');
}

export function miniappSign(params: { ver: string; times: string; reqid: string; token: string; data: string }, secret: string) {
  const canonical = `ver=${params.ver}&times=${params.times}&reqid=${params.reqid}&token=${params.token}&data=${params.data}&secret=${secret}`;
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function mapDeliyunVehicle(value: Record<string, unknown>): DeliyunVehicle {
  return {
    id: stringValue(value.id), plate: stringValue(value.plateNum), cardNo: nullableString(value.cardNo),
    carType: nullableString(value.carType), cardType: nullableString(value.cardType),
    beginDate: nullableString(value.beginDate), endDate: nullableString(value.endDate),
    ownerName: nullableString(value.pname), ownerPhone: nullableString(value.pmobile), address: nullableString(value.addr),
    cardPoolId: deliyunRelationId(value.cardPoolId), cardPoolName: nullableString(value.cardPoolName),
    garageNames: [], civilDefenseAuthorized: false, poolPeriods: [],
  };
}

/** 德立云用 0 / "0" 表示未关联；不能把它当成真实车位池 ID。 */
export function deliyunRelationId(value: unknown): string | null {
  const id = nullableString(value);
  return id && id !== '0' ? id : null;
}

function stringList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : value === null || value === undefined ? [] : [value];
  return Array.from(new Set(raw.map((item) => stringValue(item)).filter(Boolean)));
}

function findNamedOptionId(items: unknown, expectedName: string): string | null {
  if (!Array.isArray(items)) return null;
  const match = items.find((item) => item && typeof item === 'object' &&
    stringValue((item as Record<string, unknown>).tname ?? (item as Record<string, unknown>).name) === expectedName) as Record<string, unknown> | undefined;
  return match ? nullableString(match.id) : null;
}

export function legacyDeliyunSign(params: Record<string, string>, secret: string) {
  const canonical = Object.entries(params).filter(([, value]) => value !== '').sort(([left], [right]) => left.localeCompare(right, 'en'))
    .map(([key, value]) => `${key}=${value}`).join('&');
  return createHash('md5').update(`${canonical}&accessKeySecret=${secret}`, 'utf8').digest('hex');
}

function randomRequestId() { return randomBytes(24).toString('base64url').slice(0, 32); }
/** 房号比对键：228/06/0502、228-6-502 都归一成 228/6/502；不足两段（只有室号）返回空 */
export function normalizeRoomKey(value: string): string {
  const parts = value.trim().split(/[\/\-－—\s]+/).filter(Boolean).map((p) => p.replace(/^0+(?=\d)/, ''));
  return parts.length >= 2 ? parts.slice(-3).join('/') : '';
}

/** 同一户：段数相同则全等；一边带弄号一边不带（吴泾一村没有弄号）时比较后两段（楼/室） */
export function roomKeyMatches(a: string, b: string): boolean {
  const x = normalizeRoomKey(a); const y = normalizeRoomKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const xs = x.split('/'); const ys = y.split('/');
  if (xs.length === ys.length) return false;
  return xs.slice(-2).join('/') === ys.slice(-2).join('/');
}

function normalizePlate(value: string) { return value.replace(/[\s·]/g, '').toUpperCase(); }
function isFullPlate(value: string) { return /^[京津冀晋蒙辽吉黑沪苏浙皖闽赣鲁豫鄂湘粤桂琼渝川贵云藏陕甘青宁新][A-HJ-NP-Z][A-HJ-NP-Z0-9]{5,6}$/.test(value); }
function stringValue(value: unknown) { return typeof value === 'string' ? value.trim() : value === null || value === undefined ? '' : String(value); }
function nullableString(value: unknown) { const text = stringValue(value); return text || null; }
function numberValue(value: unknown) { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : null; }
function isDateOnly(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00+08:00`);
  return !Number.isNaN(parsed.getTime()) && shanghaiDateOnly(parsed) === value;
}
function dateOnlyFromValue(value: unknown) {
  const text = stringValue(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : '';
}
function dateOnlyFromEpoch(value: unknown) {
  const epoch = Number(value);
  if (!Number.isFinite(epoch) || epoch <= 0) return '';
  return shanghaiDateOnly(new Date(epoch * 1000));
}

export function shanghaiDateOnly(date: Date): string {
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const value = (type: string) => parts.find(part => part.type === type)?.value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function miniappErrorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('DELIYUN_AUTH')) return '德立云专用账号登录已失效或无权限，请核对账号状态';
  if (message === 'DELIYUN_LOGIN_NO_TOKEN') return '德立云专用账号登录未返回有效会话';
  if (message === 'DELIYUN_PROJECT_NOT_FOUND') return '德立云账号下未找到指定项目，请核对项目名称与账号权限';
  if (message === 'DELIYUN_CRYPTO_CONFIG') return '德立云小程序协议配置不完整';
  if (/ECONNABORTED|ETIMEDOUT/.test(message)) return '德立云连接超时，请检查服务器网络';
  return '德立云专用账号连接失败，请核对账号、协议配置或服务状态';
}

function deliyunErrorMessage(status: number, payload: DeliyunResponse | undefined) {
  const code = payload?.ecode === undefined ? '' : `（代码 ${String(payload.ecode)}）`;
  const detail = typeof payload?.msg === 'string' && payload.msg.trim() ? payload.msg.trim() : `HTTP ${status}`;
  if (detail.includes('版本号')) return `停车 API 版本号不正确${code}，请从德立云“接口授权”详情复制当前版本号`;
  if (/commKey|项目|车场/i.test(detail)) return `停车场 commKey 不正确或无权限${code}`;
  if (/sign|签名|AccessKey|密钥/i.test(detail)) return `AccessKey 签名未通过${code}，请核对接口授权与当前签名规则`;
  return `德立云连接验证失败${code}：${detail}`;
}
