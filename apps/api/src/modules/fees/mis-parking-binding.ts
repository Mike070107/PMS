import { ConflictException } from '@nestjs/common';
interface Binding {
  tenant:number; house:number; registration:string; plate:string; previous:string|null; operator:number;
}
export async function saveParkingBinding(
  query:(sql:string,params:unknown[])=>Promise<unknown[]>, input:Binding,
) {
  const rows=await query(`INSERT INTO mis_parking_bindings AS b
    (tenant_id,house_id,registration_id,plate,operator_id) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (tenant_id,registration_id) DO UPDATE
    SET plate=EXCLUDED.plate,operator_id=EXCLUDED.operator_id,updated_at=now()
    WHERE b.house_id=EXCLUDED.house_id AND (b.plate=$6 OR b.plate=EXCLUDED.plate)
    RETURNING plate`,[input.tenant,input.house,input.registration,input.plate,input.operator,input.previous]);
  if(!rows.length)throw new ConflictException('车位绑定已变化，请刷新后核对');
  return {plate:input.plate};
}
