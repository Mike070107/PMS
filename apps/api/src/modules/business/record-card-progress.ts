import {withObservedCards} from '../access-card-issuance/observed-card';
import {rejectedBeforeWrite,uncertainCardWrites} from '../access-card-issuance/card-write-rejection';
import {accessCardUserDisplayName} from '../access-card-issuance/access-card-routing';
import {DataSource} from 'typeorm';
import {AccessCardIssueEvent} from '../../entities/access-card-issue-event.entity';

export type CardNode = {observedIcCardNo?:string|null;at:string|Date;step:string;status:string;message:string|null;station:string|null;sequence:number|null;
  buildings:{name:string;status:string;databaseWritten:boolean}[]};

// 保留原始审计记录，办理详情只取每张卡、每栋楼各步骤的最新回执。
export function cardMilestones(nodes:CardNode[]) {
  const seen=new Set<string>();
  const retrying=new Set<string>();
  const latest:CardNode[]=[];
  const ordered=[...nodes].sort((a,b)=>new Date(b.at).getTime()-new Date(a.at).getTime());
  // 旧助手曾在写后校验失败后再次验卡。只有后续写卡成功回执能解除待核对。
  const decisive=new Map<number|null,CardNode>();
  for(const n of ordered){
    if(n.step==='card_write' && !decisive.has(n.sequence) &&
       (n.status==='succeeded'||uncertainCardWrites.includes(n.message??'')))decisive.set(n.sequence,n);
  }
  for(const source of ordered){
    const evidence=decisive.get(source.sequence);
    if(evidence && evidence!==source && evidence.status!=='succeeded' &&
       (source.step==='card_write'||source.step==='card_retry'))continue;
    const node={...source};
    const step=node.step==='card_retry'?'card_write':['access_retry','access_retry_auto'].includes(node.step)?'access_grant':node.step;
    const key=String(node.sequence)+':'+step;
    const childKey=key+':building:';
    if(seen.has(key))continue;
    if(step==='access_grant' && node.step!==step){
      if(!seen.has(childKey)&&!retrying.has(key)){
        retrying.add(key);
        latest.push(node);
      }
      continue;
    }
    if(retrying.has(key)){
      node.buildings=node.buildings.filter(row=>row.status==='controller_uploaded');
      if(!node.buildings.length)continue;
    }
    if(!node.buildings.length){
      if(seen.has(childKey))continue;
      seen.add(key);
    }else{
      node.buildings=node.buildings.filter(row=>!seen.has(childKey+row.name));
      if(!node.buildings.length)continue;
      seen.add(childKey);
      for(const row of node.buildings)seen.add(childKey+row.name);
      if(step==='access_db'&&node.buildings.every(row=>row.status==='access_db_written')){
        node.status='succeeded';
        node.message='楼栋门禁库写入成功';
      }
      if(step==='access_grant'&&node.buildings.every(row=>row.status==='controller_uploaded')){
        node.status='succeeded';
        node.message='楼栋门禁权限已下发并确认';
      }
    }
    if(step==='card_write'&&rejectedBeforeWrite.includes(node.message??'')){
      node.status='failed';
      node.message+='。请换卡后在原单重新验卡。';
    }
    if(step==='card_write'&&uncertainCardWrites.includes(node.message??'')){
      node.status='failed';
      node.message+='。请核对原卡，禁止重新写卡。';
    }
    if (node.step==='card_write' && node.status==='failed' && node.observedIcCardNo!==undefined) {
      const label=node.observedIcCardNo?'本次读取 IC 卡号 '+node.observedIcCardNo:'本次未读到卡号';
      if (!node.observedIcCardNo || !node.message?.includes(node.observedIcCardNo)) node.message=label+' · '+(node.message||'写卡失败');
    }
    latest.push(node);
  }
  return latest;
}

export async function recordCardProgress(db:DataSource,tenant:number,batches:number[],events:AccessCardIssueEvent[]){
  await withObservedCards(db.manager,tenant,events);
  const items=await db.query(`SELECT i.id,i.batch_id,i.sequence,i.card_completed_at,i.legacy_synced_at,i.access_completed_at,
    i.controller_results,i.ic_card_no,i.legacy_house_sequence,b.address_snapshot,b.project_phase,b.workstation_id,
    COALESCE((SELECT jsonb_object_agg(g.id::text,g.building_no) FROM buildings g
      WHERE g.tenant_id=b.tenant_id AND b.target_building_ids @> jsonb_build_array(g.id)),'{}'::jsonb) AS targets,
    a.name AS bound_station FROM access_card_issue_items i JOIN access_card_issue_batches b ON b.tenant_id=i.tenant_id AND b.id=i.batch_id
    LEFT JOIN access_card_agents a ON a.tenant_id=b.tenant_id AND a.kind='issuer' AND a.agent_key=b.workstation_id
    WHERE i.tenant_id=$1 AND i.batch_id=ANY($2::int[]) ORDER BY i.sequence`,[tenant,batches]);
  const standard=await db.query(`SELECT t.issuance_item_id,t.operation,t.status,t.completed_at,w.name AS station,t.integration_key
    FROM local_integration_tasks t JOIN access_card_issue_items i ON i.tenant_id=t.tenant_id AND i.id=t.issuance_item_id
    LEFT JOIN local_integrations w ON w.tenant_id=t.tenant_id AND w.key=t.integration_key
    WHERE t.tenant_id=$1 AND i.batch_id=ANY($2::int[]) AND t.operation IN ('card.inspect','card.write') AND t.completed_at IS NOT NULL`,[tenant,batches]);
  const result=new Map<number,{phase:string|null;targets:string[];events:CardNode[]}>();
  for(const batch of batches){
    const cards=items.filter((i:any)=>i.batch_id===batch);
    const targets=cards[0]?.targets||{};
    const buildings=(rows:unknown)=>Array.isArray(rows)?rows.filter(r=>r&&typeof r==='object').map(r=>({
      name:String(r.buildingNo||targets[String(r.buildingId)]||(r.buildingId?'档案 #'+r.buildingId:'楼栋未记录')),
      status:String(r.status||''),databaseWritten:r.accessDatabaseWritten===true})):[];
    const batchEvents=events.filter(e=>e.batchId===batch);
    const nodes:CardNode[]=[];
    // 原始事件按时间、ID 正序读取。相同时间优先使用最后收到的回执。
    for(const e of [...batchEvents].reverse()){
      const detail=e.detail||{}, item=cards.find((i:any)=>i.id===e.itemId);
      const sequence=item?.sequence??(Number(detail.sequence)||null);
      const rows=Array.isArray(detail.controllerResults)?detail.controllerResults:[];
      const node:CardNode={at:e.createdAt,step:e.step,status:e.status,message:e.message,sequence,
        ...(typeof detail.observedIcCardNo==='string'||detail.observedIcCardNo===null ? {observedIcCardNo:detail.observedIcCardNo} : {}),
        station:typeof detail.stationName==='string'?detail.stationName:e.step==='card_write'?item?.bound_station||null:null,
        buildings:e.step==='access_db'?buildings(rows):[]};
      if(e.step!=='access_grant'||!rows.length){nodes.push(node);continue;}
      // 网关可能合并上报门禁库和控制板结果，区分明确未写库与缺少独立回执。
      const failed=(r:any)=>r?.accessDatabaseWritten===false&&r.status==='controller_failed';
      const grants=rows.filter(r=>!failed(r));
      if(grants.length)nodes.push({...node,buildings:buildings(grants)});
      const dbRows=rows.filter(r=>r?.accessDatabaseWritten===true||failed(r));
      if(dbRows.length){
        const hasFailure=dbRows.some(failed);
        nodes.push({...node,step:'access_db',status:hasFailure?'failed':'succeeded',station:null,
          message:hasFailure?(e.message||'楼栋门禁库写入未确认')+'。请检查门禁库连接后重试。':'助手在本次下发回执中确认门禁库已写入',
          buildings:buildings(dbRows.map(r=>({...r,status:failed(r)?'access_db_failed':'access_db_written'})))});
      }
    }
    for(const i of cards){
      const tasks=standard.filter((r:any)=>r.issuance_item_id===i.id);
      for(const task of tasks)nodes.push({at:task.completed_at,step:task.operation==='card.inspect'?'card_inspect':'card_write',
        status:task.status,station:task.station||task.integration_key,sequence:i.sequence,message:'标准工作站回执',buildings:[]});
      const has=(step:string)=>batchEvents.some(e=>e.itemId===i.id&&e.step===step&&e.status==='succeeded');
      if(!tasks.some((t:any)=>t.operation==='card.write'&&t.status==='succeeded')&&i.card_completed_at&&!has('card_write'))nodes.push({at:i.card_completed_at,step:'card_write',status:'succeeded',station:i.bound_station,sequence:i.sequence,message:'发卡条目已记录写卡完成',buildings:[]});
      if(i.legacy_synced_at&&!has('legacy_sync'))nodes.push({at:i.legacy_synced_at,step:'legacy_sync',status:'succeeded',station:null,sequence:i.sequence,message:'捷顺同步完成记录',buildings:[]});
      if(i.access_completed_at&&!has('access_grant'))nodes.push({at:i.access_completed_at,step:'access_grant',status:'succeeded',station:null,sequence:i.sequence,message:'门禁下发完成记录',buildings:buildings(i.controller_results)});
    }
    for(const node of nodes){
      if(node.step!=='card_write'||node.status!=='succeeded')continue;
      const item=cards.find((i:any)=>i.sequence===node.sequence);
      if(item?.ic_card_no&&item.address_snapshot)node.message=`写卡成功 · IC ${item.ic_card_no} · 用户 ${accessCardUserDisplayName(item.address_snapshot,item.legacy_house_sequence)}`;
    }
    result.set(batch,{phase:cards[0]?.project_phase??null,targets:Object.values(targets).map(String),events:cardMilestones(nodes)});
  }
  return result;
}
