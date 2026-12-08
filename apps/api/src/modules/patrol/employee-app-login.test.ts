import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {AuthService} from '../auth/auth.service';
import {AccessService} from '../access/access.service';

test('员工 App 签发会话前验证独立登录授权，后台巡检权限不代替 App 登录',async()=>{
  const service=Object.create(AuthService.prototype);
  const user={id:81,role:'staff',tenantId:7};
  let issued=0;
  const pages:Record<string,{view:boolean}>={patrol:{view:true},'app:patrol':{view:true}};
  service.authenticateStaffAccount=async(account:string,password:string)=>{
    assert.equal(account,'guard');assert.equal(password,'fixture-password');return user;
  };
  service.accessService={getAccess:async()=>({pages}),hasPermission:AccessService.prototype.hasPermission};
  service.issueStaffTokens=async()=>{issued++;return {user}};
  const login=()=>service.employeeAppLogin({account:' guard ',password:'fixture-password'},{source:'staff-android'});
  await assert.rejects(login(),/未授权/);assert.equal(issued,0);
  pages['app:staff-login']={view:true};
  assert.equal((await login()).patrol,true);
  pages['app:patrol'].view=false;
  assert.equal((await login()).patrol,false);
  pages['app:staff-login'].view=false;
  await assert.rejects(login(),/未授权/);assert.equal(issued,2);
});
