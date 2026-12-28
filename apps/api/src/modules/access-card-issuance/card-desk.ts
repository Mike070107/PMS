import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { EntityManager } from 'typeorm';
import { icToWg } from './access-card-routing';

type Room = {communityId:number; phase2:boolean};
type AgentStage = 'moveProfile'|'moveRevoke'|'moveGrant'|'move'|'scan'|'lookup'|'permissions'|'verify'|'reset'|'revoke'|'remove';
const steps:Record<AgentStage,string> = {
  moveProfile:'access_gateway',moveRevoke:'access_gateway',moveGrant:'access_gateway',
  move:'legacy_sync',scan:'issuer',lookup:'legacy_sync',permissions:'access_gateway',verify:'legacy_sync',
  reset:'issuer',revoke:'access_gateway',remove:'legacy_sync',
};
const stagesFor = (kind:string)=>Object.keys(steps).filter(k=>steps[k as AgentStage]===kind);
const validUid = (uid:unknown)=>typeof uid==='string' && /^[0-9A-F]{8}$/.test(uid);
const active = "stage NOT IN ('ready','done','unknown')";
// A lost commit receipt can only trigger a read-back, never another allocation.
const claimable = "(lease IS NULL OR (stage='move' AND until_at<=now()))";
const transferStages=['moveProfile','moveRevoke','moveGrant'];
const sameStation = "(stage NOT IN ('moveProfile','moveRevoke','moveGrant') OR card->>'gateway'=$3) AND (stage<>'move' OR station=$3) AND (stage NOT IN ('scan','reset') OR station=$3)";
const scopeCheck=(id:number,scope:number[]|null)=>{
  if(scope && !scope.includes(id)) throw new ForbiddenException('该卡不在当前管理范围内');
};
const officeFor=async(em:EntityManager,tenant:number,community:number)=>{
  const [row]=await em.query(`SELECT coalesce(c.office_id,p.office_id) office FROM communities c LEFT JOIN communities p
    ON p.id=c.parent_id AND p.tenant_id=c.tenant_id WHERE c.tenant_id=$1 AND c.id=$2 AND c.enabled`,[tenant,community]);
  if(!row?.office)throw new BadRequestException('该小区未设置物业管理处');
  return Number(row.office);
};

export class CardDesk {
  constructor(private db:EntityManager,private tenant:number,private resolve:(name:string)=>Promise<Room|null>){}

  private async available(em:EntityManager,station:string,write:boolean){
    const [agent]=await em.query(`SELECT capabilities FROM access_card_agents WHERE tenant_id=$1 AND agent_key=$2
      AND enabled AND kind='issuer' AND last_seen_at>now()-interval '30 seconds'`,[this.tenant,station]);
    if(!agent) throw new ConflictException('工作站离线，请检查助手后刷新');
    if(!agent.capabilities.cardDesk) throw new ConflictException('请先升级该工作站的 PMS 数据同步助手');
    if(write&&!agent.capabilities.cardWrite)throw new ConflictException('该工作站的写卡模板未就绪');
  }

  async command(op:string,b:any,user:number,scope:number[]|null):Promise<any>{
    const t=this.tenant,c=Number(b?.communityId),station=String(b?.station??'');
    if(op==='pendingMoves'){
      const rows=await this.db.query(`SELECT *,until_at<=now() expired,changed_at<now()-interval '45 seconds' delayed
        FROM access_card_desk WHERE tenant_id=$1 AND stage=ANY($2::text[])
        AND ($3::int[] IS NULL OR community_id=ANY($3)) ORDER BY changed_at DESC`,[t,transferStages,scope]);
      return rows.map((j:any)=>this.view(j));
    }
    if(op==='offices')return this.db.query(`SELECT o.id,o.name,min(c.id) AS "communityId",
      array_agg(c.id) AS communities FROM communities c LEFT JOIN communities p ON p.tenant_id=c.tenant_id AND p.id=c.parent_id
      JOIN management_offices o ON o.tenant_id=c.tenant_id AND o.id=coalesce(c.office_id,p.office_id)
      WHERE c.tenant_id=$1 AND c.enabled AND o.enabled AND ($2::int[] IS NULL OR c.id=ANY($2))
      GROUP BY o.id,o.name ORDER BY o.name`,[t,scope]);
    if(!Number.isSafeInteger(c)||c<=0)throw new BadRequestException('请选择小区');
    scopeCheck(c,scope);
    return this.db.transaction(async em=>{
      const office=await officeFor(em,t,c);
      if(op==='settings'||op==='default'){
        if(op==='default'){
          await this.available(em,station,true);
          await em.query(`INSERT INTO access_card_office_readers(tenant_id,office_id,station,changed_by)
            VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,office_id) DO UPDATE SET
            station=excluded.station,changed_by=excluded.changed_by,changed_at=now()`,[t,office,station,user]);
        }
        const [pref]=await em.query('SELECT station FROM access_card_office_readers WHERE tenant_id=$1 AND office_id=$2',[t,office]);
        const pending=await em.query(`SELECT id,uid,stage,station FROM access_card_desk WHERE tenant_id=$1 AND office_id=$2
          AND operator_id=$3 AND cancelling AND stage<>'done' AND ($4::int[] IS NULL OR community_id=ANY($4))
          ORDER BY changed_at DESC LIMIT 10`,[t,office,user,scope]);
        return {station:pref?.station??null,office,pending};
      }
      if(op==='move'){
        if(!validUid(b.uid))throw new BadRequestException('卡号无效');
        await em.query('SELECT pg_advisory_xact_lock($1,hashtext($2))',[t,b.uid]);
        await em.query('SELECT tenant_id FROM access_card_index_sync WHERE tenant_id=$1 FOR UPDATE',[t]);
        const [prev]=await em.query(`SELECT *,until_at<=now() expired FROM access_card_desk WHERE tenant_id=$1 AND uid=$2
          AND (stage IN ('move','moveProfile','moveRevoke','moveGrant') OR (cancelling AND stage<>'done')) FOR UPDATE`,[t,b.uid]);
        if(prev){
          if(prev.stage!=='move'||prev.card.target!==b.target||prev.card.sourceId!==b.sourceId||prev.card.personId!==b.personId||prev.operator_id!==user)
            throw new ConflictException('此卡正在修改房号或注销，请先核对原操作');
          if(!prev.fault&&(prev.lease||Date.now()-new Date(prev.changed_at).getTime()<45000))return this.view(prev);
        }
        await this.assertIdle(em,b.uid,!!b.route);
        if(b.route)b.gateway=await this.transferGateway(em);
        const [agent]=await em.query(`SELECT agent_key FROM access_card_agents WHERE tenant_id=$1 AND enabled
          AND kind='legacy_sync' AND capabilities->>'roomEdit'='true' AND last_seen_at>now()-interval '30 seconds'
          ORDER BY last_seen_at DESC LIMIT 1`,[t]);
        if(!agent)throw new ConflictException('请检查捷顺同步助手是否在线并已升级至 2.6.32 或更高版本');
        if(prev){
          await em.query('UPDATE access_card_desk SET station=$2 WHERE id=$1',[prev.id,agent.agent_key]);
          await this.advance(em,prev,'move');return this.view(prev);
        }
        const id=randomUUID();
        await em.query(`INSERT INTO access_card_desk(id,tenant_id,office_id,community_id,operator_id,station,stage,uid,card)
          VALUES($1,$2,$3,$4,$5,$6,'move',$7,$8)`,[id,t,office,c,user,agent.agent_key,b.uid,JSON.stringify(b)]);
        return {id,stage:'move'};
      }
      if(op==='scan'){
        await this.available(em,station,false);
        const id=randomUUID();
        await em.query(`INSERT INTO access_card_desk(id,tenant_id,office_id,community_id,operator_id,station,stage)
          VALUES($1,$2,$3,$4,$5,$6,'scan')`,[id,t,office,c,user,station]);
        return {id,stage:'scan',station};
      }
      if(!/^[\da-f-]{36}$/i.test(String(b.id)))throw new BadRequestException('查询编号无效');
      const [j]=await em.query(`SELECT *, (lease IS NOT NULL AND until_at<=now()) expired,
        changed_at < now()-interval '45 seconds' delayed FROM access_card_desk
        WHERE id=$1 AND tenant_id=$2 AND office_id=$3 AND (operator_id=$4 OR stage IN ('moveProfile','moveRevoke','moveGrant','moved')) FOR UPDATE`,[b.id,t,office,user]);
      if(!j)throw new NotFoundException('查询记录不存在');
      scopeCheck(j.community_id,scope);
      if(op==='retryMove'){
        if(!transferStages.includes(j.stage))return this.view(j);
        if(!j.fault&&!j.expired&&(!j.delayed||j.lease))return this.view(j);
        await this.assertIdle(em,j.uid,true);
        j.card.gateway=await this.transferGateway(em);
        j.events.unshift({stage:j.stage,at:new Date().toISOString(),operatorId:user,retry:true});
        await this.advance(em,j,j.stage);
      }else if(op==='cancel'){
        if(j.card?.route)throw new ConflictException('请重新查卡再注销');
        if(j.uid!==b.uid || station!==j.station || !validUid(j.uid))throw new ConflictException('卡号或工作站已改变，请重新查询');
        if(j.cancelling)return this.view(j);
        if(j.stage!=='ready'||!j.card?.icNo||j.fault||Date.now()-new Date(j.changed_at).getTime()>120000)
          throw new ConflictException('请重新查询并核实这张卡');
        await this.available(em,j.station,true);
        await em.query('SELECT pg_advisory_xact_lock($1,hashtext($2))',[t,j.uid]);
        await em.query('SELECT tenant_id FROM access_card_index_sync WHERE tenant_id=$1 FOR UPDATE',[t]);
        const [moving]=await em.query("SELECT 1 FROM access_card_desk WHERE tenant_id=$1 AND uid=$2 AND stage IN ('move','moveProfile','moveRevoke','moveGrant')",[t,j.uid]);
        if(moving)throw new ConflictException('正在修改房号，请稍后重新查卡');
        await this.assertIdle(em,j.uid,j.card.phase2);
        const [other]=await em.query("SELECT 1 FROM access_card_desk WHERE tenant_id=$1 AND uid=$2 AND cancelling AND stage<>'done'",[t,j.uid]);
        if(other)throw new ConflictException('此卡正在注销，请在原工作站继续');
        j.cancelling=true;
        await this.advance(em,j,'verify');
      }else if(op==='retry'){
        if(!j.cancelling||j.stage==='done'||(!j.fault&&!j.expired&&(!j.delayed||j.lease)))return this.view(j);
        if(j.stage==='reset')await this.available(em,j.station,true);
        if(j.stage==='verify')await this.assertIdle(em,j.uid,j.card.phase2);
        await this.advance(em,j,j.stage);
      }else if(op!=='status')throw new BadRequestException('无效操作');
      return this.view(j);
    });
  }

  private async transferGateway(em:EntityManager){
    const agents=await em.query(`SELECT agent_key FROM access_card_agents WHERE tenant_id=$1 AND enabled
      AND kind='access_gateway' AND capabilities->>'roomTransfer'='true' AND last_seen_at>now()-interval '30 seconds'`,[this.tenant]);
    if(agents.length!==1)throw new ConflictException('请核对二期门禁网关在线状态，需唯一启用的 2.6.33 或更高版本网关');
    return agents[0].agent_key;
  }

  private view(j:any){
    const fault=j.fault||(j.expired?'工作站未返回结果，请核对后重试':j.delayed && !j.lease && steps[j.stage as AgentStage]?'助手未接单，请检查对应电脑是否在线并已升级':'');
    const id=Number(j.card?.sourceId);
    const record=j.stage==='ready' && !fault && !j.cancelling && Number.isSafeInteger(id) && id>0
      ? {id,communityId:j.community_id,icCardNo:j.uid,wgCardNo:icToWg(j.uid),personName:j.card.personName,
        roomLabel:j.card.personName,issuedAt:j.card.issuedAt} : undefined;
    const card=j.card && {record,personName:j.card.personName,issuedAt:j.card.issuedAt,icNo:j.card.icNo,
      phase2:j.card.phase2,source:j.card.source};
    return {communityId:j.community_id,route:j.card?.route,newName:j.card?.newName,id:j.id,stage:j.stage,station:j.station,uid:j.uid,card,targets:j.targets,
      cancelling:j.cancelling,fault,events:j.events};
  }

  private async assertIdle(em:EntityManager,uid:string,phase2:boolean){
    if(phase2){
      // The gateway sees only the first three bytes. Never revoke another UID's doors.
      const [shared]=await em.query(`SELECT 1 FROM access_card_legacy_index
        WHERE tenant_id=$1 AND uid<>$2 AND left(uid,6)=left($2,6)
        UNION ALL SELECT 1 FROM access_card_issue_items WHERE tenant_id=$1 AND ic_card_no<>$2
          AND wg_card_no=$3 LIMIT 1`,[this.tenant,uid,icToWg(uid)]);
      if(shared)throw new ConflictException('此卡与其他 IC 卡共用楼栋卡号，已停止操作，请核对原登记');
    }
    const [busy]=await em.query(`SELECT 1 FROM access_card_issue_items i JOIN access_card_issue_batches b
      ON b.id=i.batch_id AND b.tenant_id=i.tenant_id WHERE i.tenant_id=$1 AND i.ic_card_no=$2
      AND (b.status<>'completed' OR i.legacy_sync_status<>'synced')
      UNION ALL SELECT 1 FROM access_card_authorizations WHERE tenant_id=$1 AND (ic_card_no=$2 OR wg_card_no=$3)
      AND status IN ('running','pending') LIMIT 1`,[this.tenant,uid,icToWg(uid)]);
    if(busy)throw new ConflictException('此卡还有未完成的发卡或授权，请先处理原记录');
  }

  async pending(kind:string,key:string){
    const allowed=stagesFor(kind);
    if(!allowed.length)return false;
    const rows=await this.db.query(`SELECT 1 FROM access_card_desk WHERE tenant_id=$1
      AND stage=ANY($2::text[]) AND ${sameStation} AND fault IS NULL AND ${claimable} AND ${active}
      AND (stage NOT IN ('scan','reset') OR changed_at>now()-interval '40 seconds') LIMIT 1`,[this.tenant,allowed,key]);
    return !!rows.length;
  }

  async claim(kind:string,key:string):Promise<any>{
    const allowed=stagesFor(kind);
    if(!allowed.length)throw new ForbiddenException();
    return this.db.transaction(async em=>{
      const [j]=await em.query(`SELECT * FROM access_card_desk WHERE tenant_id=$1 AND stage=ANY($2::text[])
        AND ${sameStation} AND fault IS NULL AND ${claimable} AND ${active}
        AND (stage NOT IN ('scan','reset') OR changed_at>now()-interval '40 seconds')
        ORDER BY changed_at LIMIT 1 FOR UPDATE SKIP LOCKED`,[this.tenant,allowed,key]);
      if(!j)return {task:null};
      const lease=randomUUID();
      await em.query("UPDATE access_card_desk SET lease=$2,agent=$3,until_at=now()+interval '120 seconds' WHERE id=$1",[j.id,lease,key]);
      const route=j.card?.route;
      const buildings=j.stage==='moveRevoke'?[route[0]]:j.stage==='moveGrant'?[route[1]]:j.stage==='moveProfile'?route:j.targets;
      return {task:{newName:j.card?.newName,readBackOnly:j.stage==='move'&&!!j.lease,target:j.card?.target,id:j.id,stage:j.stage,lease,uid:j.uid,wgCardNo:j.uid?icToWg(j.uid):null,
        sourceId:kind==='legacy_sync'?j.card?.sourceId:undefined,personId:kind==='legacy_sync'?j.card?.personId:undefined,
        icNo:j.card?.icNo,phase2:j.card?.phase2,targetBuildings:buildings,
        personName:kind==='legacy_sync'?j.card?.personName:undefined,issuedAt:kind==='legacy_sync'?j.card?.issuedAt:undefined}};
    });
  }

  private async advance(em:EntityManager,j:any,stage:string,fault:string|null=null){
    j.events.unshift({stage:j.stage,at:new Date().toISOString(),ok:stage===j.stage&&!fault?null:!fault,message:fault});
    j.stage=stage;j.fault=fault;j.expired=false;j.delayed=false;
    await em.query(`UPDATE access_card_desk SET uid=$2,stage=$3,card=$4,targets=$5,cancelling=$6,fault=$7,
      events=$8,lease=NULL,agent=NULL,until_at=NULL,changed_at=now(),community_id=$9 WHERE id=$1`,
      [j.id,j.uid,stage,j.card?JSON.stringify(j.card):null,JSON.stringify(j.targets),j.cancelling,fault,JSON.stringify(j.events),j.community_id]);
  }
  // Mirror only confirmed steps in the existing authorization history; no queued command is created.
  private async recordTransfer(em:EntityManager,j:any,operation:string,target:any,results:any[]){
    const {houseId,target:room,newName}=j.card;
    await em.query(`INSERT INTO access_card_authorizations(tenant_id,house_id,history_row_id,room_key,card_sequence,
      operation,ic_card_no,wg_card_no,target_buildings,controller_results,idempotency_key,status,attempt,
      requested_at,completed_at,created_by,updated_by)
      VALUES($1,$2,0,$3,$4,$5,$6,$7,$8,$9,$10,'completed',1,$11,now(),$12,$12)`,
      [this.tenant,houseId,room,Number(newName.split('/').pop()),operation,j.uid,icToWg(j.uid),
       JSON.stringify([target]),JSON.stringify(results),'room:'+j.id+':'+operation,j.changed_at,j.operator_id]);
  }

  async report(kind:string,key:string,b:any){
    return this.db.transaction(async em=>{
      const [j]=await em.query(`SELECT * FROM access_card_desk WHERE id=$1 AND tenant_id=$2 AND agent=$3
        AND lease=$4 AND until_at>now() FOR UPDATE`,[b.id,this.tenant,key,b.lease]);
      if(!j||j.stage!==b.stage||steps[j.stage as AgentStage]!==kind)
        throw new ForbiddenException('回执与当前读卡任务不符');
      const fail=async(msg:string)=>{await this.advance(em,j,j.stage,msg.slice(0,250));return {ok:true}};
      if(b.ok!==true){
        // Verification is read-only. A mismatch here must not lock a card that was never touched.
        if(j.stage==='verify')j.cancelling=false;
        if(j.stage==='move'&&b.unchanged===true){
          await this.advance(em,j,'rejected',String(b.error||'原登记已变化，请刷新'));return {ok:true};
        }
        return fail(String(b.error||'助手执行失败，请核对后重试'));
      }
      if(j.stage!=='scan' && b.uid!==j.uid) return fail('卡号不一致，已停止');
      switch(j.stage){
        case 'move': {
          const r=b.record;
          const prefix=j.card.target+'/';
          if(r?.sourceId!==j.card.sourceId||r.personId!==j.card.personId||typeof r.personName!=='string'
            ||!r.personName.startsWith(prefix)||!/^[1-9]\d*$/.test(r.personName.slice(prefix.length)))
            return fail('捷顺回读不一致，请核对原登记');
          j.card.newName=r.personName;
          const args=[this.tenant,j.uid,j.card.sourceId,r.personName];
          await em.query('UPDATE access_card_index_sync SET lease_id=NULL,lease_until=NULL WHERE tenant_id=$1',[this.tenant]);
          await em.query('UPDATE access_card_legacy_index SET person_name=$4 WHERE tenant_id=$1 AND uid=$2 AND source_id=$3',args);
          await em.query(`UPDATE access_card_desk SET fault='房号已修改，请重新查卡' WHERE tenant_id=$1 AND uid=$2 AND stage='ready'`,args.slice(0,2));
          await em.query(`UPDATE access_card_legacy_snapshots s SET refreshed_at=NULL,lease_agent_key=NULL,lease_expires_at=NULL,
            history=coalesce((SELECT jsonb_agg(CASE WHEN upper(r->>'icCardNo')=$2 THEN
              r||jsonb_build_object('personName',$3::text,'sequence',$4::int) ELSE r END)
              FROM jsonb_array_elements(s.history) r WHERE s.room_key IN ('__recent_js_cards__',$5)
                OR upper(coalesce(r->>'icCardNo',''))<>$2),'[]'::jsonb)
            WHERE tenant_id=$1 AND (room_key IN ($5,$6,'__recent_js_cards__') OR EXISTS(
              SELECT 1 FROM jsonb_array_elements(s.history) r WHERE upper(r->>'icCardNo')=$2))`,
            [this.tenant,j.uid,r.personName,Number(r.personName.slice(prefix.length)),j.card.target,j.card.originalRoom]);
          await this.advance(em,j,j.card.route?'moveProfile':'moved');break;
        }
        case 'moveProfile': {
          if(b.profileName!==j.card.newName)return fail('二期门禁房号回读不一致，请核对');
          const [old,next]=j.card.route;
          await this.recordTransfer(em,j,'access_database_only',next,[{buildingId:next.id,buildingNo:next.buildingNo,
            accessSystem:next.accessSystem,status:'access_db_written',acknowledgement:'二期人事房号已回读 '+b.profileName}]);
          await this.advance(em,j,old.id===next.id?'moved':'moveRevoke');break;
        }
        case 'moveRevoke':
        case 'moveGrant': {
          const [old,next]=j.card.route;
          const revoke=j.stage==='moveRevoke';
          const has=(target:any)=>b.permissions.some((p:any)=>p?.accessSystem===target.accessSystem&&Number(p.buildingNo)===Number(target.buildingNo));
          if(b.confirmedId!==(revoke?old:next).id||!Array.isArray(b.permissions)||has(old)||(!revoke&&!has(next)))
            return fail('控制器确认或权限回读不一致，请核对当前楼栋');
          const target=revoke?old:next;
          if(!Array.isArray(b.receipts)||!b.receipts.length||b.receipts.some((r:any)=>r?.buildingId!==target.id||
             r.accessSystem!==target.accessSystem||Number(r.buildingNo)!==Number(target.buildingNo)||
             r.status!==(revoke?'controller_removed':'controller_uploaded')))return fail('未取得对应楼栋的控制器回执');
          await this.recordTransfer(em,j,revoke?'controller_revoke':'controller_upload',target,b.receipts);
          j.targets=b.permissions;
          await em.query(`UPDATE access_card_legacy_snapshots SET permission_refreshed_at=NULL
            WHERE tenant_id=$1 AND room_key IN ($2,$3,'__recent_js_cards__')`,[this.tenant,j.card.originalRoom,j.card.target]);
          await this.advance(em,j,revoke?'moveGrant':'moved');break;
        }
        case 'scan':
          if(!validUid(b.uid))return fail('未读取到有效卡号，请放稳卡片后重试');
          j.uid=b.uid;await this.advance(em,j,'lookup');break;
        case 'lookup': {
          const r=b.record;
          if(!r){
            const [pending]=await em.query('SELECT id FROM access_card_issue_items WHERE tenant_id=$1 AND ic_card_no=$2',[this.tenant,j.uid]);
            if(pending)return fail('PMS 有记录，捷顺未返回登记。请先核对原办理进度');
            await this.advance(em,j,'unknown');break;
          }
          if(!/^\d{1,19}$/.test(r.sourceId)||!/^\d{1,19}$/.test(r.personId)||typeof r.personName!=='string')
            return fail('捷顺登记不完整，请核对原系统');
          const room=await this.resolve(r.personName);
          if(!room||await officeFor(em,this.tenant,room.communityId)!==j.office_id)return fail('未匹配到本管理处房号，请核对原登记');
          j.community_id=room.communityId;
          const [pms]=await em.query(`SELECT i.id,i.legacy_person_id,b.community_id FROM access_card_issue_items i JOIN access_card_issue_batches b
             ON b.id=i.batch_id AND b.tenant_id=i.tenant_id WHERE i.tenant_id=$1 AND i.ic_card_no=$2`,[this.tenant,j.uid]);
          if(pms&&pms.community_id!==room.communityId)return fail('捷顺和 PMS 的小区不一致，请先核对');
          if(pms?.legacy_person_id!=null && String(pms.legacy_person_id)!==r.personId)
            return fail('捷顺和 PMS 的登记用户不一致，请核对原发卡记录');
          j.card={sourceId:r.sourceId,personId:r.personId,icNo:Number(r.icNo)||null,personName:r.personName,
            issuedAt:r.issuedAt,source:pms?'PMS':'捷顺门禁系统',phase2:room.phase2,itemId:pms?.id??null};
          await this.advance(em,j,room.phase2?'permissions':'ready');break;
        }
        case 'permissions': {
          if(!Array.isArray(b.permissions))return fail('未收到楼栋核对结果');
          const seen=new Set<string>();
          for(const row of b.permissions){
            const no=Number(row.buildingNo);
            if(!Number.isInteger(no)||no<1||no>999||!['mjsystem','iccard'].includes(row.accessSystem))
              return fail('有无法识别的楼栋，请核查原权限');
            const k=row.accessSystem+':'+no;
            if(!seen.has(k))j.targets.push({id:j.targets.length+1,buildingNo:String(no),accessSystem:row.accessSystem});
            seen.add(k);
          }
          await this.advance(em,j,'ready');break;
        }
        case 'verify': await this.advance(em,j,'reset');break;
        case 'reset': await this.advance(em,j,j.card.phase2?'revoke':'remove');break;
        case 'revoke':
          if(!Array.isArray(b.permissions)||b.permissions.length)return fail('原楼栋权限仍有残留，请核实后重试');
          await this.advance(em,j,'remove');break;
        case 'remove':
          await this.release(em,j);await this.advance(em,j,'done');break;
        default: throw new ConflictException('任务已结束');
      }
      return {ok:true};
    });
  }

  private async release(em:EntityManager,j:any){
    const t=this.tenant;
    // Fence pages read before the legacy delete so an in-flight sync cannot resurrect the old UID.
    await em.query('UPDATE access_card_index_sync SET lease_id=NULL,lease_until=NULL WHERE tenant_id=$1',[t]);
    await em.query('DELETE FROM access_card_legacy_index WHERE tenant_id=$1 AND uid=$2 AND source_id=$3',[t,j.uid,j.card.sourceId]);
    const [item]=await em.query('SELECT id,batch_id FROM access_card_issue_items WHERE tenant_id=$1 AND ic_card_no=$2 FOR UPDATE',[t,j.uid]);
    if((item?.id??null)!==j.card.itemId)throw new ConflictException('原发卡记录已改变，停止清理');
    if(item){
      await em.query(`INSERT INTO access_card_issue_events(tenant_id,batch_id,item_id,step,status,message,detail)
        VALUES($1,$2,$3,'card_retired','succeeded',$5,$4)`,
        [t,item.batch_id,item.id,JSON.stringify({icCardNo:j.uid,operatorId:j.operator_id,deskId:j.id}),`IC 卡号 ${j.uid} 已注销，原办理及收费记录保留`]);
      await em.query('UPDATE access_card_issue_items SET ic_card_no=NULL,wg_card_no=NULL WHERE tenant_id=$1 AND id=$2',[t,item.id]);
      await em.query('DELETE FROM access_card_legacy_card_checks WHERE tenant_id=$1 AND item_id=$2 AND ic_card_no=$3',[t,item.id,j.uid]);
    }
    await em.query(`UPDATE access_card_legacy_snapshots s SET refreshed_at=NULL,permission_refreshed_at=NULL,
      permission_subjects=coalesce((SELECT jsonb_agg(r) FROM jsonb_array_elements(s.permission_subjects) r WHERE coalesce(r->>'wgCardNo','')<>$3),'[]'::jsonb),
      permissions=coalesce((SELECT jsonb_agg(r) FROM jsonb_array_elements(s.permissions) r WHERE coalesce(r->>'wgCardNo','')<>$3),'[]'::jsonb),
      history=coalesce((SELECT jsonb_agg(r) FROM jsonb_array_elements(s.history) r WHERE upper(coalesce(r->>'icCardNo',''))<>$2),'[]'::jsonb)
      WHERE tenant_id=$1 AND EXISTS(SELECT 1 FROM jsonb_array_elements(s.history) r WHERE upper(r->>'icCardNo')=$2)`,[t,j.uid,icToWg(j.uid)]);
  }
}

// An old retry must not restore permissions to a returned or subsequently reassigned card.
export async function guardCardGrant(em:EntityManager,tenant:number,uid:string,created?:Date){
  if(!validUid(uid))return;
  await em.query('SELECT tenant_id FROM access_card_index_sync WHERE tenant_id=$1 FOR UPDATE',[tenant]);
  const [moving]=await em.query(`SELECT 1 FROM access_card_desk WHERE tenant_id=$1 AND uid=$2
    AND (stage IN ('move','moveProfile','moveRevoke','moveGrant') OR (stage='moved' AND changed_at>$3::timestamptz)) LIMIT 1`,
    [tenant,uid,created??new Date()]);

  const [blocked]=await em.query(`SELECT 1 FROM access_card_desk d WHERE tenant_id=$1 AND uid=$2 AND cancelling
    AND (stage<>'done' OR changed_at>=$3::timestamptz OR NOT EXISTS (
      SELECT 1 FROM access_card_legacy_index i WHERE i.tenant_id=d.tenant_id AND i.uid=d.uid))
    LIMIT 1`,[tenant,uid,created??new Date()]);
  if(blocked)throw new ConflictException('此卡正在注销或原登记已注销，请先刷新发卡历史');
  if(moving)throw new ConflictException('房号正在变更或已变更，请核对最新权限');
}
