import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {CardServiceDesk1797970000000} from '../../migrations/1797970000000-CardServiceDesk';
import {CardDesk,guardCardGrant} from './card-desk';

test('物业处默认工作站、查卡、换卡拒绝、分步注销、离线续办与释放查重',async()=>{
  const pg=new PGlite();
  const manager=(db:any):any=>({
    query:async(s:string,p:any[]=[])=>(await db.query(s,p)).rows,
    transaction:(work:any)=>pg.transaction(tx=>work(manager(tx)))
  });
  const em=manager(pg);
  try{
    await new CardServiceDesk1797970000000().up(em);
    await pg.exec(`
      create table communities(id int,tenant_id int,office_id int,parent_id int,enabled boolean);
      insert into communities values(1,1,9,null,true),(2,1,null,1,true),(3,1,8,null,true);
      create table access_card_agents(tenant_id int,agent_key text,enabled boolean,kind text,capabilities jsonb,last_seen_at timestamptz);
      insert into access_card_agents values(1,'desk',true,'issuer','{"cardDesk":true,"cardWrite":true}',now());
      create table access_card_issue_items(id int,tenant_id int,batch_id int,ic_card_no text,wg_card_no text,card_status text,legacy_sync_status text,access_status text,legacy_person_id int);
      insert into access_card_issue_items values(7,1,8,'7070EE94','23828784','card_completed','synced','controller_uploaded',222);
      create table access_card_issue_batches(id int,tenant_id int,community_id int,status text);
      insert into access_card_issue_batches values(8,1,2,'completed');
      create table access_card_authorizations(tenant_id int,ic_card_no text,wg_card_no text,status text);
      create table access_card_issue_events(tenant_id int,batch_id int,item_id int,step text,status text,message text,detail jsonb);
      create table access_card_legacy_card_checks(tenant_id int,item_id int,ic_card_no text,allocated_ic_no int);
      insert into access_card_legacy_card_checks values(1,7,'7070EE94',60000);
      create table access_card_index_sync(tenant_id int,lease_id uuid,lease_until timestamptz);
      create table access_card_legacy_index(tenant_id int,uid text,source_id bigint);
      insert into access_card_legacy_index values(1,'7070EE94',111);
      create table access_card_legacy_snapshots(tenant_id int,history jsonb,refreshed_at timestamptz,permission_refreshed_at timestamptz,permission_subjects jsonb, permissions jsonb);
      insert into access_card_legacy_snapshots values(1,'[{"icCardNo":"7070EE94"},{"icCardNo":"AABBCCDD"}]',now(),now(),'[]','[{"wgCardNo":"23828784"}]');
    `);
    const desk=new CardDesk(em,1,async()=>({communityId:2,phase2:true}));
    const call=(op:string,extra:any={})=>desk.command(op,{communityId:2,station:'desk',...extra},4,[1,2,3]);
    await call('default');
    assert.equal((await call('settings',{communityId:1})).station,'desk');
    assert.notEqual((await call('settings',{communityId:3})).station,'desk');
    await assert.rejects(desk.command('settings',{communityId:3},4,[2]));
    const {id}=await call('scan');
    const run=async(kind:string,stage:string,data:any={})=>{
      const key=kind==='issuer'?'desk':kind;
      const {task}=await desk.claim(kind,key);
      assert.equal(task.stage,stage);
      await assert.rejects(desk.report(kind,'wrong',{...task,ok:true,...data}));
      await desk.report(kind,key,{...task,ok:true,...data});
      await assert.rejects(desk.report(kind,key,{...task,ok:true,...data}));
    };
    assert.equal((await desk.claim('issuer','other')).task,null);
    await run('issuer','scan',{uid:'7070EE94'});
    await run('legacy_sync','lookup',{record:{sourceId:'111',icNo:60000,personName:'228/26/1103/10',issuedAt:'2024-04-10',personId:'222'}});
    await run('access_gateway','permissions',{permissions:[{buildingNo:'26',accessSystem:'mjsystem'}]});
    const view=await call('status',{id});
    assert.equal(view.card.record.id,111);
    assert.equal(view.card.record.icCardNo,view.uid);
    assert.equal(view.card.source,'PMS');assert.equal(view.card.personName,'228/26/1103/10');
    await assert.rejects(call('cancel',{id,uid:'00000000'}));
    await pg.exec("INSERT INTO access_card_legacy_index VALUES (1,'7070EE95',999)");
    await assert.rejects(call('cancel',{id,uid:'7070EE94'}),/楼栋卡号/);
    await pg.exec("DELETE FROM access_card_legacy_index WHERE source_id=999");
    await call('cancel',{id,uid:'7070EE94'});
    await assert.rejects(guardCardGrant(em,1,'7070EE94'),/注销/);
    await run('legacy_sync','verify');
    await run('issuer','reset',{ok:false,error:'卡片已更换'});
    assert.equal((await desk.claim('legacy_sync','legacy')).task,null);
    await call('retry',{id});await run('issuer','reset');
    await run('access_gateway','revoke',{ok:false,error:'26 号楼离线'});
    assert.equal((await call('status',{id})).stage,'revoke');
    assert.equal((await em.query('select * from access_card_legacy_index')).length,1);
    await call('retry',{id});await run('access_gateway','revoke',{permissions:[]});
    await run('legacy_sync','remove');
    assert.equal((await call('status',{id})).stage,'done');
    assert.equal((await em.query('select * from access_card_issue_items'))[0].ic_card_no,null);
    assert.equal((await em.query('select * from access_card_legacy_index')).length,0);
    assert.equal((await em.query('select * from access_card_legacy_card_checks')).length,0);
    const events=await em.query('select * from access_card_issue_events');
    assert.equal(events.length,1);
    assert.equal(events[0].step,'card_retired');assert.match(events[0].message,/7070EE94/);
    assert.equal((await em.query('select * from access_card_issue_batches'))[0].status,'completed');
    const [snap]=await em.query('select * from access_card_legacy_snapshots');
    assert.deepEqual(snap.history,[{icCardNo:'AABBCCDD'}]);assert.deepEqual(snap.permissions,[]);
    await assert.rejects(guardCardGrant(em,1,'7070EE94',new Date(0)),/注销/);
    await pg.exec("INSERT INTO access_card_legacy_index VALUES (1,'7070EE94',222)");
    await guardCardGrant(em,1,'7070EE94',new Date(Date.now()+1000));
    await assert.rejects(guardCardGrant(em,1,'7070EE94',new Date(0)),/注销/);
    const unknown=await call('scan');
    await run('issuer','scan',{uid:'AABBCCDD'});
    await run('legacy_sync','lookup',{record:null});
    assert.equal((await call('status',{id:unknown.id})).stage,'unknown');
    await assert.rejects(call('cancel',{id:unknown.id,uid:'AABBCCDD'}));
    const legacy=await call('scan');
    await run('issuer','scan',{uid:'7070EE94'});
    await run('legacy_sync','lookup',{record:{sourceId:'222',icNo:1234,personName:'228/26/1103/11',personId:'333'}});
    await run('access_gateway','permissions',{permissions:[]});
    assert.equal((await call('status',{id:legacy.id})).card.source,'捷顺门禁系统');
  }finally{await pg.close()}
});
