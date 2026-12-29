import test from 'node:test';
import assert from 'node:assert/strict';
import {MisFeesService} from './mis-fees.service';

const user:any={tenantId:1,id:8};
const plate='沪A12345';
const family=/亲情车.*免费.*续期.*月租车.*核对车牌/;
function setup(identity:string,active=false){
 const row={database:'parking2',fields:{P_plate:plate,Car_Brand:identity}};
 const service:any=Object.create(MisFeesService.prototype);
 service.houses={manager:{query:async(sql:string)=>sql.includes('family_cars')&&active?[{id:1}]:[]}};
 service.parking={createParkingQuery:async()=>({status:'completed',term:plate,rows:[row]})};
 service.scope=async()=>[{id:1,offices:['02']}];
 service.resolveParkingHouse=async()=>({community:{id:1,offices:['02']},house:{lane:'1',buildingNo:'2',roomNo:'3',road:'测试路'}});
 service.parkingRegistrations=async()=>({registrations:[{registrationId:'12',ownerId:'22',boundPlate:plate,officeCode:'02',garageCode:'001',monthlyAmount:'150.0000',rateFrom:'2020-01-01'}]});
 service.read=async()=>({recordset:[{registrationId:'12',ownerId:'22',id:'42',feeCode:'04',period:'202701',amount:'150.0000'}]});
 return service;
}
test('现场亲情车无本地档案也拦截泊位费预检和正式收费共用的账单读取',async()=>{
 await assert.rejects(setup('亲情车').postingContext(1,['42'],user,{}),family);
});
test('亲情车不能预览或提交收费应收',async()=>{
 await assert.rejects(setup('亲情车').previewParkingMonths(1,'12','04','202701',1,user,{}),family);
});
test('本地有效亲情车也不能收费',async()=>{
 await assert.rejects(setup('月租车',true).postingContext(1,['42'],user,{}),family);
});
test('月租车核验通过，未知身份不放行',async()=>{
 assert.equal((await setup('月租车').postingContext(1,['42'],user,{})).registrationId,'12');
 await assert.rejects(setup('').postingContext(1,['42'],user,{}),/核对车牌/);
});
