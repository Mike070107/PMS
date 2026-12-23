import { createContext } from 'react';
import { accessCardIssuance } from '@pms/api-client';
import { groupByPlate, normPlate } from '@/lib/parking-fields';

export const RegistrationRenewal = createContext<((plate: string) => void) | null>(null);

export async function checkRegistration(plate: string, cancelled: () => boolean) {
  const term = normPlate(plate);
  let q = await accessCardIssuance.createParkingQuery(term);
  for (let n = 0; n < 24 && (q.status === 'pending' || q.status === 'running'); n++) {
    await new Promise(resolve => window.setTimeout(resolve, 1500));
    if (cancelled()) return null;
    q = await accessCardIssuance.parkingQuery(q.id);
  }
  if (cancelled()) return null;
  if (q.status !== 'completed') throw new Error('一期、二期车牌查重未完成，尚未收款，请重新查重。');
  return { id: q.id, exists: groupByPlate(q.rows).some(g => normPlate(g.plate) === term) };
}
