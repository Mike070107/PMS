import { parkingRoomAddress, parkingShopDoor } from './parking-query.util';
import type { ParkingHistoryChange } from '../../entities/parking-history.entity';
import type { ParkingOwnerFieldHints, ParkingOwnerValues } from '../../entities/parking-owner-update.entity';
import type { ParkingSnapshotValues } from './parking-history.util';

const labels: Record<keyof ParkingOwnerValues, string> = {
  name: '姓名',
  phone: '电话',
  room: '房号',
  note: '备注',
};

export function normalizeParkingOwnerValues(input: Partial<ParkingOwnerValues> | undefined): ParkingOwnerValues {
  return {
    name: clean(input?.name),
    phone: clean(input?.phone),
    room: clean(input?.room),
    note: cleanMultiline(input?.note),
  };
}

export function normalizeParkingOwnerFieldHints(input: ParkingOwnerFieldHints | undefined): ParkingOwnerFieldHints {
  return Object.fromEntries(Object.entries(input ?? {}).flatMap(([key, value]) => {
    const cleaned = clean(value)?.replace(/^Owner__/, '') ?? null;
    return cleaned ? [[key, cleaned]] : [];
  })) as ParkingOwnerFieldHints;
}

export function parkingOwnerChanges(before: ParkingOwnerValues, after: ParkingOwnerValues): ParkingHistoryChange[] {
  return (Object.keys(labels) as Array<keyof ParkingOwnerValues>).flatMap((field) =>
    before[field] === after[field] ? [] : [{
      field,
      label: labels[field],
      before: before[field],
      after: after[field],
    }]);
}

/** 与助手 AppendPmsSource 保持一致：只有备注允许补 PMS 来源，其他读回值必须逐项一致。 */
export function parkingOwnerWriteMismatches(requested: ParkingOwnerValues, actual: ParkingOwnerValues): string[] {
  const expected = normalizeParkingOwnerValues(requested);
  const marker = '操作来源：PMS系统';
  if (!expected.note?.includes(marker)) expected.note = expected.note ? `${expected.note}\n${marker}` : marker;
  return parkingOwnerChanges(expected, normalizeParkingOwnerValues(actual)).map((change) => change.label);
}

/** P_Owner 电话/房号属于住户；Car_Issue.P_note 只属于目标车牌，不能扩散给同户其他车。 */
export function applyParkingOwnerSnapshot(
  snapshot: ParkingSnapshotValues, result: ParkingOwnerValues, plate: string,
): ParkingSnapshotValues {
  return {
    ...snapshot,
    ownerName: result.name,
    phone: result.phone,
    room: result.room,
    note: snapshot.plate?.trim().toUpperCase() === plate.trim().toUpperCase() ? result.note : snapshot.note,
  };
}

export function supportsParkingOwnerUpdates(version?: string | null): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major >= 2) return major > 2 || minor >= 3;
  return major === 0 && minor >= 7;
}

/** 房号选择、旧库重名编号和原车辆读回保护必须同时由新版助手执行。 */
export function supportsParkingOwnerRebind(version?: string | null): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\.|$)/.exec(version ?? '');
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && (minor > 5 || (minor === 5 && patch >= 20)));
}

/** 2.5.23 起跨库资料复用不再触碰车牌到期日。 */
export function supportsParkingVehicleSync(version?: string | null): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return major > 2 || (major === 2 && (minor > 5 || (minor === 5 && patch >= 23)));
}

/** 跨库车库授权、车辆类型修改和真实 Car_ID 下发需要 2.5.21 起的新停车操作协议。 */
export function supportsParkingAuthorizationFixes(version?: string | null): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return major > 2 || (major === 2 && (minor > 5 || (minor === 5 && patch >= 21)));
}

/** 2.5.55 起调整车库授权同时写入二期大车库车位，并在事务内读回。 */
export function supportsGarageSpaceSelection(version?: string | null): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\.|$)/.exec(version ?? '');
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && (minor > 5 || (minor === 5 && patch >= 55)));
}

/** 2.6.18 起，人工调整授权逐库同步住户资料和有效期并回查。 */
export function supportsGarageDeregistration(version?: string | null): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\.|$)/.exec(version ?? '');
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && (minor > 6 || (minor === 6 && patch >= 18)));
}

/** 2.5.47 起停车下发必须等待 P_Download 覆盖全部现行授权通道，不能只确认入队。 */
export function supportsParkingDeviceConfirmation(version?: string | null): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && (minor > 5 || (minor === 5 && patch >= 47)));
}

/** 联查结果存在 Owner__ 列时只从住户表取值，防止误把 Car_Issue 同名栏位当成住户资料。 */
export function parkingOwnerJoinedFieldValue(
  fields: Record<string, string | number | boolean | null>,
  aliases: readonly string[],
): string | null {
  const ownerEntries = Object.entries(fields).filter(([key]) => key.startsWith('Owner__'));
  const entries = ownerEntries.length
    ? ownerEntries.map(([key, value]) => [key.slice('Owner__'.length), value] as const)
    : Object.entries(fields).filter(([, value]) => value !== null && String(value).trim() !== '');
  const normalize = (value: string) => value.toLowerCase().replace(/[\s_\-./]/g, '');
  for (const alias of aliases) {
    const normalizedAlias = normalize(alias.replace(/^Owner__/, ''));
    const exact = entries.find(([key]) => normalize(key) === normalizedAlias);
    if (exact) return clean(exact[1]);
  }
  for (const alias of aliases) {
    const normalizedAlias = normalize(alias.replace(/^Owner__/, ''));
    const partial = entries.find(([key]) => normalize(key).includes(normalizedAlias));
    if (partial) return clean(partial[1]);
  }
  return null;
}

/**
 * 旧库房号可能在姓名栏或地址栏，逐列验证。
 * 姓名只接受明确的人名列，避免把 228-31-702 当成姓名。
 */
export function parkingLegacyOwnerValuesFromFields(
  fields: Record<string, string | number | boolean | null>,
  database?: string | null,
): Pick<ParkingOwnerValues, 'name' | 'phone' | 'room'> {
  let room: string | null = null;
  for (const alias of ['ownername', 'owneradd', 'roomno', 'houseno', 'owneraddress', 'address', 'proom', 'roomnumber', 'addr', 'room', '房号', '地址']) {
    const candidate = parkingOwnerJoinedFieldValue(fields, [alias]);
    if (parkingRoomAddress(candidate, database) || parkingShopDoor(candidate)) {
      room = candidate;
      break;
    }
  }
  return {
    name: null,
    phone: clean(parkingOwnerJoinedFieldValue(fields,
      ['mobile', 'telephone', 'phone', 'tel', 'ptel', 'ownertel', 'ownermobile', 'ownerphone', '手机', '电话'])),
    room,
  };
}

function clean(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text || null;
}

function cleanMultiline(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\r\n?/g, '\n').split('\n').map((line) => line.trim()).join('\n').trim();
  return text || null;
}
