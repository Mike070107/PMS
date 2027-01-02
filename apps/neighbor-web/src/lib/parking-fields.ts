import { legacyParkingRoomField } from '@pms/shared-types';
/**
 * 停车库查询结果的字段解析 + 车库授权位解码。
 *
 * 旧 SQL Server 的列名又乱又有历史拼写（Sart_Time、Car_Beand…），
 * 这里照旧 parking 页的 fieldAliases 规则：大小写不敏感、去掉 [\s_-./]，
 * 先精确再子串；房号/电话/备注优先取 Owner__ 开头的连表列。
 * 车库授权藏在 P_Effective / P_Download 两串 256 位的 '0'/'1' 里，
 * 位号 = 通道号（1 起算，字符下标 = 通道-1）。通道映射三方一致：
 * 后端 garageBitsMatch、现场助手 GarageChannels、旧页面 garageRows。
 */
import type { ParkingQueryRow } from '@pms/api-client/src/endpoints/access-card-issuance';

type Fields = Record<string, string | number | boolean | null>;

const ALIASES = {
  plate: ['carno', 'carcode', 'carnumber', 'plateno', 'plate', 'license', '车牌'],
  ownerName: ['ownername', '车主姓名'],
  room: ['ownername', 'roomno', 'owneradd', 'address', 'room', '房号', '地址'],
  phone: ['mobile', 'ownertel', 'ownerphone', '手机', '电话'],
  space: ['parkno', 'parkingno', 'spaceno', 'berth', 'garage', 'pspaces', '车位', '地库'],
  begin: ['stratime', 'sarttime', 'starttime', 'startdate', 'begindate'],
  expiry: ['enddate', 'expiredate', 'endtime', '到期', '有效期'],
  // Car_Brand/Car_Beand是旧库车型；Car_Lei是授权类型编码，不能优先覆盖车型。
  vehicleModel: ['carbrand', 'carbeand', '车辆身份', '车型'],
  identity: ['carbrand', 'carbeand', '车辆类型', '车辆身份', '身份', '性质', 'carlei'],
  note: ['pnote', 'remark', 'note', '备注'],
  effective: ['peffective'],
  download: ['pdownload'],
  ownerId: ['ownerid', '住户编号', '业主编号'],
} as const;

export type FieldGroup = keyof typeof ALIASES;

const norm = (s: string) => s.toLowerCase().replace(/[\s_\-./]/g, '');

/** 按别名组取值；房号/电话/备注这类连表列优先取 Owner__ 开头的 */
export function field(fields: Fields | undefined, group: FieldGroup, preferOwner = false): string {
  if (!fields) return '';
  if (group === 'room') return legacyParkingRoomField(fields)?.value ?? '';
  const aliases = ALIASES[group] as readonly string[];
  const keys = Object.keys(fields).filter((k) => {
    const v = fields[k];
    return v !== null && v !== undefined && v !== '';
  });
  const matches = keys.filter((k) => {
    const nk = norm(k);
    return aliases.some((a) => nk === a || nk.includes(a));
  });
  if (!matches.length) return '';
  if (group === 'identity' || group === 'vehicleModel') {
    for (const alias of aliases) {
      const key = matches.find(k => norm(k) === alias) ?? matches.find(k => norm(k).includes(alias));
      if (key) return String(fields[key]);
    }
  }
  if (preferOwner) {
    const owned = matches.find((k) => norm(k).includes('owner'));
    if (owned) return String(fields[owned]);
  }
  return String(fields[matches[0]]);
}

/** 原始位串（不裁剪、不去空格），用于车库通道解码 */
export function rawBits(fields: Fields | undefined, group: 'effective' | 'download'): string {
  if (!fields) return '';
  const aliases = ALIASES[group] as readonly string[];
  const k = Object.keys(fields).find((key) => {
    const nk = norm(key);
    return aliases.some((a) => nk === a || nk.includes(a));
  });
  return k && typeof fields[k] === 'string' ? (fields[k] as string) : '';
}

/** 车辆授权类型：旧库 Car_Brand 归一 */
export function vehicleIdentity(raw: string): string {
  const s = (raw || '').toString();
  if (s.includes('亲情')) return '亲情车';
  if (s.includes('租')) return '租户车';
  if (s.includes('业主') || s.includes('住户')) return '住户车';
  return s ? `旧库车辆类型 ${s}` : '未标注';
}

/** 外部身份仅用于展示；月票车不直接决定住户车-1/2或价格。 */
export function deliyunVehicleIdentity(row: { cardType?: string | null; carType?: string | null; cardPoolName?: string | null; remark?: string | null }): string | null {
  if (row.cardType?.trim() === '月票车') return '住户车';
  for (const raw of [row.cardType, row.cardPoolName, row.remark]) {
    if (!raw) continue;
    if (raw.includes('亲情车')) return '亲情车';
    if (raw.includes('租户车')) return '租户车';
    if (raw.includes('住户车') || raw.includes('业主车')) return '住户车';
  }
  return null;
}

/** 车辆类别固定配色；按可见类别而非旧库来源着色。 */
export function identityTone(value?: string | null): 'property' | 'ok' | 'acc' | 'warn' | 'mute' {
  const text = value || '';
  if (text.includes('产权')) return 'property';
  if (text.includes('亲情')) return 'acc';
  if (text.includes('租')) return 'warn';
  if (text.includes('住户') || text.includes('业主')) return 'ok';
  return 'mute';
}

export interface GarageDef {
  /** 依赖的车库：选它就必须同时选这个（二期大车库/人防都要过二期地面） */
  requires?: 'phase1' | 'phase2';
  key: 'phase1' | 'phase2' | 'main' | 'civil';
  label: string;
  db: 'parking1' | 'parking2' | 'deliyun';
  channels: number[];
}

// 按现场相机位置命名。旧库的二期临时车和月租车入口名称相反。
const channelNames: Readonly<Partial<Record<number, string>>> = {
  5: '一期大门入口',
  7: '一期大门出口',
  9: '二期大门入口临时车通道',
  11: '二期大门入口月租车通道',
  13: '二期大门出口',
  15: '大车库3号入口',
  17: '大车库3号出口',
  19: '大车库10号入口',
  21: '大车库10号出口',
};

export function parkingChannelName(id: number) {
  return channelNames[id] ?? '通道名称待核对';
}

const receiptLabels: Record<string,string> = {
  confirmed:'已确认', unreachable:'相机连接失败', timeout:'相机响应超时', cameraMismatch:'未查到匹配有效期',
  failed:'下载失败', pending:'处理中', missing:'未找到队列', unverified:'队列已处理，下载位未确认',
  mismatch:'档案或授权不符', unknown:'回执不明',
};

export function parkingChannelResults(db: string, fields: Fields) {
  const effective=rawBits(fields,'effective'), download=rawBits(fields,'download');
  const ready=fields.PmsMeta__DeviceRead==='v1';
  return GARAGES.filter(g=>g.db===db).flatMap(g=>g.channels)
    .filter(n=>effective[n-1]==='1' || (db==='parking2' && [9,11,13].includes(n) && ready &&
      download[n-1]==='1' && fields['PmsMeta__Device'+n]!=null))
    .map(n=>{
      const camera=fields['PmsMeta__Camera'+n];
      const raw=ready ? String(fields['PmsMeta__Device'+n] ?? 'unknown') : 'unknown';
      const state=raw==='confirmed' && download[n-1]!=='1' ? 'unverified' :
        raw==='confirmed' && camera && camera!=='confirmed' ? String(camera) : raw;
      const offline=[camera,state].some(x=>x==='unreachable' || x==='timeout');
      const detail=camera==='unreachable' && state!==camera ? ' · 相机连接失败'
        : camera==='timeout' && state!==camera ? ' · 相机响应超时'
        : camera==='cameraMismatch' && state!==camera ? ' · 有效期未匹配'
        : camera==='confirmed' && state!=='confirmed' ? ' · 相机日期相符' : '';
      return {n,name:parkingChannelName(n),state,offline,done:state==='confirmed',
        label:(receiptLabels[state] ?? '回执不明')+detail};
    });
}

// 旧流水的说明里可能包含通道列表。只转换通道字段，保留日期与任务号。
export function parkingReceiptNote(note: string) {
  return note.replace(/(通道[：: ]*)(\d+(?:、\d+)*)(?![\d-])/g,
    (_, prefix, ids: string) => prefix + ids.split('、').map(id => parkingChannelName(Number(id))).join('、'));
}

/** 车库 → 通道映射（三方一致：phase1=5,7 / phase2=9,11,13 / main=15,17,19,21；人防在德立云不走位串） */
export const GARAGES: GarageDef[] = [
  { key: 'phase1', label: '一期地面车库', db: 'parking1', channels: [5, 7] },
  { key: 'phase2', label: '二期地面车库', db: 'parking2', channels: [9, 11, 13] },
  // 二期大车库 / 二期人防车库 都在二期小区里，进库必须先过二期地面入口，
  // 所以授权它们时二期地面必须一起授权（requires = 自动带上、且不能单独取消）
  { key: 'main', label: '二期大车库', db: 'parking2', channels: [15, 17, 19, 21], requires: 'phase2' },
  { key: 'civil', label: '二期人防车库', db: 'deliyun', channels: [], requires: 'phase2' },
];

const bitOn = (str: string, ch: number) => typeof str === 'string' && str.charAt(ch - 1) === '1';

export interface GarageState {
  authorized: boolean;
  downloaded: boolean;
  legacyDownloadStatus?: 'normal' | 'pending';
  present: boolean; // 该车库所在库里有没有这条车牌记录
}

/** 单个车库在某车牌分组里的授权 / 下发状态 */
export function garageState(rows: ParkingQueryRow[], g: GarageDef): GarageState {
  if (g.key === 'civil') return { authorized: false, downloaded: false, present: false };
  const row = rows.find((r) => r.database === g.db);
  if (!row) return { authorized: false, downloaded: false, present: false };
  const eff = rawBits(row.fields, 'effective');
  const dl = rawBits(row.fields, 'download');
  const onChannels = g.channels.filter((c) => bitOn(eff, c));
  const authorized = onChannels.length > 0;
  const downloaded = authorized && onChannels.every((c) => bitOn(dl, c));
  const stateKey = Object.keys(row.fields).find(key => norm(key) === 'carzt');
  const state = stateKey ? String(row.fields[stateKey]).trim() : '';
  const legacyDownloadStatus = state === '0' ? 'normal' : state === '1' ? 'pending' : undefined;
  return { authorized, downloaded, legacyDownloadStatus, present: true };
}

/** 车牌归一：大写、去空格和分隔符，用于把 parking1 / parking2 同一车牌并成一组 */
export function normPlate(p: string): string {
  return (p || '').toString().toUpperCase().replace(/[\s·\-]/g, '');
}

export function plateMatchScore(plate: string, query: string): number {
  const value = normPlate(plate), term = normPlate(query);
  if (!term) return 0;
  if (value === term) return 5;
  if (value.slice(1) === term) return 4;
  if (value.startsWith(term) || value.slice(1).startsWith(term)) return 3;
  if (value.endsWith(term)) return 2;
  return value.includes(term) ? 1 : 0;
}

export interface PlateGroup {
  plate: string;
  rows: ParkingQueryRow[];
}

/** 把查询结果按车牌分组（一张车牌可能同时在一期/二期库里） */
export function groupByPlate(rows: ParkingQueryRow[]): PlateGroup[] {
  const map = new Map<string, PlateGroup>();
  for (const r of rows) {
    const plate = field(r.fields, 'plate');
    const key = normPlate(plate) || `__row_${map.size}`;
    const g = map.get(key);
    if (g) g.rows.push(r);
    else map.set(key, { plate: plate || '（无车牌）', rows: [r] });
  }
  return [...map.values()];
}
