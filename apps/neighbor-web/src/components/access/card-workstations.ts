import type { AccessCardReadiness } from '@pms/api-client/src/endpoints/access-card-issuance';

export interface CardWorkstation { id: string; name: string; resourceId?: string; reason?: string; action?: string }
export const workstationKey = (station: CardWorkstation) => [station.id, station.resourceId ?? ''].join('|');

export function cardWorkstations(readiness?: AccessCardReadiness | null): CardWorkstation[] {
  return [
    ...(readiness?.agents ?? []).filter(a => a.kind === 'issuer').map(a => {
      const device = {id:a.id, name:a.name};
      if (a.status !== 'online') return {...device, reason:a.status==='degraded'?'连接异常':'助手离线', action:'请在这台电脑打开 PMS 数据同步助手并检查连接。'};
      if (a.capabilities?.cardWrite === true) return device;
      return a.capabilities?.pcscReader
        ? {...device, reason:'发卡模板未就绪', action:'读卡器已连接，写卡服务未就绪。请在这台电脑的 PMS 数据同步助手中点击“导入发卡模板”。'}
        : {...device, reason:'未检测到读卡器', action:'助手在线，未检测到 ACR122U。请接好读卡器后刷新。'};
    }),
    ...(readiness?.standardWorkstations ?? []).map(a => ({ id: a.id, resourceId: a.resourceId, name: a.name + ' · ' + a.resourceName })),
  ];
}
