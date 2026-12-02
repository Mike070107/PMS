export function parkingDatabase(office:string,garage:string,fee:string):'parking1'|'parking2' {
  if(fee==='04' && garage==='001'){
    if(office==='01')return 'parking1';
    if(office==='02'||office==='03')return 'parking2';
  }
  if(fee==='14'&&((office==='02'&&garage==='002')||(office==='03'&&garage==='003')))return 'parking2';
  throw new Error('该车库与费项尚未配置旧停车系统对应关系');
}
