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
      create table access_card_authorizations(tenant_id int,ic_card_no text,wg_card_no text,status text,
        house_id int,history_row_id int,room_key text,card_sequence int,operation text,target_buildings jsonb,
        controller_results jsonb,idempotency_key text unique,attempt int,requested_at timestamptz,completed_at timestamptz,
        created_by int,updated_by int);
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
    await pg.exec(`alter table access_card_legacy_index add column person_name text;
      alter table access_card_legacy_snapshots add column room_key text default '228/11/801',
        add column lease_agent_key text, add column lease_expires_at timestamptz;
      insert into access_card_legacy_snapshots(tenant_id,room_key,history,refreshed_at) values
        (1,'228/12/802','[]',now()),(1,'__recent_js_cards__','[{"icCardNo":"7070EE94"}]',now());
      update access_card_legacy_index set person_name='228/11/801/5';
      insert into access_card_agents values(1,'sync',true,'legacy_sync','{"cardDesk":true,"roomEdit":true}',now());`);
    const move={houseId:45,communityId:2,uid:'7070EE94',sourceId:'111',personId:'222',personName:'228/11/801/5',target:'228/12/802'};
    const job=await call('move',move);
    assert.equal(job.stage,'move');
    assert.equal((await call('move',move)).id,job.id);
    await assert.rejects(call('move',{...move,target:'228/12/803'}));
    assert.equal((await desk.claim('legacy_sync','old')).task,null);
    const first=await desk.claim('legacy_sync','sync');
    assert.equal(first.task.readBackOnly,false);
    await pg.exec("update access_card_desk set until_at=now()-interval '1 second' where stage='move'");
    const {task}=await desk.claim('legacy_sync','sync');
    assert.equal(task.readBackOnly,true);
    assert.equal(task.target,'228/12/802');
    await desk.report('legacy_sync','sync',{...task,ok:true,record:{sourceId:'111',personId:'222',personName:'228/12/802/8'}});
    assert.equal((await call('status',{id:job.id})).newName,'228/12/802/8');
    assert.equal((await em.query('select person_name from access_card_legacy_index'))[0].person_name,'228/12/802/8');
    const snapshots=await em.query('select * from access_card_legacy_snapshots order by room_key');
    assert.ok(snapshots.every((r:any)=>r.refreshed_at===null));
    assert.deepEqual(snapshots.find((r:any)=>r.room_key==='228/11/801').history,[{icCardNo:'AABBCCDD'}]);
    assert.equal(snapshots.find((r:any)=>r.room_key==='__recent_js_cards__').history[0].personName,'228/12/802/8');
    await pg.exec("delete from access_card_legacy_snapshots where room_key<>'228/11/801'; update access_card_legacy_snapshots set history='[{\"icCardNo\":\"7070EE94\"},{\"icCardNo\":\"AABBCCDD\"}]'");
    await pg.exec(`insert into access_card_agents values(1,'gateway',true,'access_gateway','{"cardDesk":true,"roomTransfer":true}',now())`);
    const old={id:11,buildingNo:'11',accessSystem:'iccard'};
    const next={id:10,buildingNo:'10',accessSystem:'mjsystem'};
    const transfer=await call('move',{...move,target:'228/10/502',route:[old,next]});
    const reply=async(kind:string,stage:string,extra:any={})=>{
      const key=kind==='legacy_sync'?'sync':'gateway';
      const {task}=await desk.claim(kind,key);
      assert.equal(task.stage,stage);
      await desk.report(kind,key,{...task,ok:true,...extra});
      return task;
    };
    await reply('legacy_sync','move',{record:{sourceId:'111',personId:'222',personName:'228/10/502/9'}});
    await assert.rejects(guardCardGrant(em,1,move.uid),/房号/);
    assert.equal((await desk.claim('access_gateway','other')).task,null);
    const profile=await reply('access_gateway','moveProfile',{profileName:'228/10/502/9'});
    assert.equal(profile.newName,'228/10/502/9');
    const revoked=await reply('access_gateway','moveRevoke',{ok:false,error:'原楼离线'});
    assert.deepEqual(revoked.targetBuildings,[old]);
    assert.equal((await desk.claim('access_gateway','gateway')).task,null);
    await call('retryMove',{id:transfer.id});
    await reply('access_gateway','moveRevoke',{confirmedId:11,receipts:[{...old,buildingId:11,status:'controller_removed'}],permissions:[{buildingNo:'26'}]});
    await reply('access_gateway','moveGrant',{confirmedId:10,permissions:[next],receipts:[]});
    assert.equal((await call('status',{id:transfer.id})).stage,'moveGrant');
    await call('retryMove',{id:transfer.id});
    const granted=await reply('access_gateway','moveGrant',{confirmedId:10,receipts:[{...next,buildingId:10,status:'controller_uploaded'}],permissions:[next,{buildingNo:'26'}]});
    assert.deepEqual(granted.targetBuildings,[next]);
    assert.equal((await call('status',{id:transfer.id})).stage,'moved');
    assert.deepEqual((await em.query('select operation from access_card_authorizations order by completed_at')).map((x:any)=>x.operation),
      ['access_database_only','controller_revoke','controller_upload']);
    const same=await call('move',{...move,target:'228/11/802',route:[old,old]});
    await reply('legacy_sync','move',{record:{sourceId:'111',personId:'222',personName:'228/11/802/6'}});
    await reply('access_gateway','moveProfile',{profileName:'228/11/802/6'});
    assert.equal((await call('status',{id:same.id})).stage,'moved');
    assert.equal((await desk.claim('access_gateway','gateway')).task,null);
    await pg.exec(`update access_card_legacy_snapshots set history='[{"icCardNo":"7070EE94"},{"icCardNo":"AABBCCDD"}]'`);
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
