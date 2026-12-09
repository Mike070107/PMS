import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Community, StaffAssignment, User } from '../../entities';
import { PatrolService } from './patrol.service';

test('班组候选人需要明确归属项目管理处、在职且具有 App 登录、查看及执行巡检权限', async () => {
  const rows = [{userId:1,officeId:8},{userId:2,officeId:null},{userId:3,officeId:7},{userId:4,officeId:8},{userId:5,officeId:8},{userId:6,officeId:8}];
  const db = {getRepository(type: unknown) {
    if(type === Community) return {findOneBy: async()=>({ officeId:8 })};
    if(type === StaffAssignment) return {findBy:async(where:any)=>rows.filter(r=>(Array.isArray(where)?where:[where]).some(w=>w.officeId===undefined || r.officeId===(w.officeId?.type==='isNull'?null:w.officeId)))};
    assert.equal(type,User);
    return {find:async({where}:any)=>where.id.value.map((id:number)=>({id,name:String(id)}))};
  }};
  const access={userIdsWithPermission:async(_:number,key:string,act:string)=>key==='app:staff-login'?[1,2,3,4,6]:act==='edit'?[1,2,3,5,6]:[1,2,3,4,5]};
  const service=new PatrolService(db as any,access as any);
  const actor={id:10,tenantId:1,role:'staff'};
  const project={id:12,parentId:11,officeId:null};
  assert.deepEqual(await service.roster(actor,project as any),[{id:1,name:'1'},{id:2,name:'2'}]);
  assert.deepEqual(await service.roster(actor,{...project,parentId:null} as any),[]);
});
