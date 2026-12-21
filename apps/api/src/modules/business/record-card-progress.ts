import {DataSource} from 'typeorm';
import {AccessCardIssueEvent} from '../../entities/access-card-issue-event.entity';

export type CardNode = {at:string|Date;step:string;status:string;message:string|null;station:string|null;sequence:number|null;
  buildings:{name:string;status:string;databaseWritten:boolean}[]};

export async function recordCardProgress(db:DataSource,tenant:number,batches:number[],events:AccessCardIssueEvent[]){
  const items=await db.query(`SELECT i.id,i.batch_id,i.sequence,i.card_completed_at,i.legacy_synced_at,i.access_completed_at,
    i.controller_results,b.project_phase,b.workstation_id,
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
    const nodes:CardNode[]=batchEvents.map(e=>{
      const detail=e.detail||{}, item=cards.find((i:any)=>i.id===e.itemId);
      return {at:e.createdAt,step:e.step,status:e.status,message:e.message,sequence:item?.sequence??(Number(detail.sequence)||null),
        station:typeof detail.stationName==='string'?detail.stationName:e.step==='card_write'?item?.bound_station||null:null,
        buildings:e.step==='access_grant'||e.step==='access_db'?buildings(detail.controllerResults):[]};
    });
    // Some gateways return the database and controller outcomes in one receipt.
    for(const e of batchEvents.filter(event=>event.step==='access_grant')){
      const rows=e.detail?.controllerResults;
      if(!Array.isArray(rows))continue;
      const confirmed=rows.filter(r=>r?.accessDatabaseWritten===true);
      if(confirmed.length)nodes.push({at:e.createdAt,step:'access_db',status:'succeeded',
        message:'助手在本次下发回执中确认门禁库已写入',station:null,
        sequence:cards.find((i:any)=>i.id===e.itemId)?.sequence??null,
        buildings:buildings(confirmed.map(r=>({...r,status:'access_db_written'})))});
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
    result.set(batch,{phase:cards[0]?.project_phase??null,targets:Object.values(targets).map(String),events:nodes.sort((a,b)=>new Date(b.at).getTime()-new Date(a.at).getTime())});
  }
  return result;
}
