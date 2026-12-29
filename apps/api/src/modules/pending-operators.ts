import type {EntityManager} from 'typeorm';

// 只查已按用户权限筛选出的事项。
export async function pendingOperators<T>(manager:EntityManager,tenant:number,rows:T[],actor:(row:T)=>number|null|undefined){
  const ids=[...new Set(rows.map(actor).filter(id=>id!=null))];
  if(!ids.length)return rows;
  const users=await manager.query('SELECT id,name FROM users WHERE tenant_id=$1 AND id=ANY($2::int[])',[tenant,ids]);
  const names=new Map<number,string>(users.map((u:{id:number;name:string})=>[Number(u.id),u.name]));
  return rows.map(row=>({...row,operatorName:names.get(Number(actor(row)))??null}));
}
