import type { AccessCardReadiness } from '@pms/api-client/src/endpoints/access-card-issuance';

export interface CardWorkstation { id: string; name: string; resourceId?: string }
export const workstationKey = (station: CardWorkstation) => [station.id, station.resourceId ?? ''].join('|');

export function cardWorkstations(readiness?: AccessCardReadiness | null): CardWorkstation[] {
  return [
    ...(readiness?.agents ?? []).filter(a => a.kind === 'issuer' && a.status === 'online' && a.capabilities?.cardWrite === true)
      .map(a => ({ id: a.id, name: a.name })),
    ...(readiness?.standardWorkstations ?? []).map(a => ({ id: a.id, resourceId: a.resourceId, name: a.name + ' · ' + a.resourceName })),
  ];
}
