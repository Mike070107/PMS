import {BadRequestException, ConflictException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {EntityManager} from 'typeorm';

const size=200;
export async function claimIndexPage(db:EntityManager,tenantId:number) {
  await db.query('INSERT INTO access_card_index_sync(tenant_id) VALUES($1) ON CONFLICT DO NOTHING',[tenantId]);
  const [page]=await db.query(`UPDATE access_card_index_sync SET lease_id=$2,lease_until=now()+interval '60 seconds'
    WHERE tenant_id=$1 AND next_at<=now() AND (lease_until IS NULL OR lease_until<now())
    RETURNING lease_id AS "leaseId",cursor_id::text AS "afterId",full_scan AS "fullScan",
    to_char((last_completed_at - interval '5 minutes') AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD"T"HH24:MI:SS') AS "since"`,
    [tenantId,randomUUID()]).then((r:any)=>Array.isArray(r[0])?r[0]:r);
  return {task:page?{...page,size}:null};
}

function field(v:unknown,max:number){
  if(typeof v!=='string'||v.length>max||v.includes('\0'))throw new BadRequestException('捷顺索引字段格式错误');
  return v.trim();
}
export async function acceptIndexPage(db:EntityManager,tenantId:number,body:any){
  if(!Array.isArray(body?.rows)||body.rows.length>size||typeof body.leaseId!=='string')
    throw new BadRequestException('捷顺索引页无效');
  return db.transaction(async em=>{
    const [sync]=await em.query('SELECT * FROM access_card_index_sync WHERE tenant_id=$1 AND lease_until>=now() FOR UPDATE',[tenantId]);
    if(!sync||!sync.lease_id||sync.lease_id!==body.leaseId)throw new ConflictException('捷顺索引同步租约已结束');
    let cursor=BigInt(sync.cursor_id);
    const rows=body.rows.map((r:any)=>{
      const id=field(r?.sourceId,20);
      if(!/^\d+$/.test(id)||BigInt(id)<=cursor)throw new BadRequestException('捷顺索引未按源记录顺序上报');
      cursor=BigInt(id);
      return {id,uid:field(r.uid,40).replace(/\s/g,'').toUpperCase(),person_no:field(r.personNo,80),
        person_name:field(r.personName,256),ic_no:field(r.icNo,40),card_status:field(r.status,32),issued_at:field(r.issuedAt,40)};
    });
    if(rows.length)await em.query(`INSERT INTO access_card_legacy_index(tenant_id,source_id,uid,person_no,person_name,ic_no,card_status,issued_at,generation)
      SELECT $1,id,uid,person_no,person_name,ic_no,card_status,issued_at,$2 FROM jsonb_to_recordset($3::jsonb)
      AS i(id bigint,uid text,person_no text,person_name text,ic_no text,card_status text,issued_at text)
      ON CONFLICT(tenant_id,source_id) DO UPDATE SET uid=excluded.uid,person_no=excluded.person_no,person_name=excluded.person_name,
      ic_no=excluded.ic_no,card_status=excluded.card_status,issued_at=excluded.issued_at,generation=excluded.generation,synced_at=now()`,
      [tenantId,sync.generation,JSON.stringify(rows)]);
    if(rows.length===size) {
      await em.query('UPDATE access_card_index_sync SET cursor_id=$2,lease_id=NULL,lease_until=NULL WHERE tenant_id=$1',[tenantId,String(cursor)]);
    } else {
      if(sync.full_scan)await em.query('DELETE FROM access_card_legacy_index WHERE tenant_id=$1 AND generation<>$2',[tenantId,sync.generation]);
      await em.query(`UPDATE access_card_index_sync SET lease_id=NULL,lease_until=NULL,cursor_id=0,
        last_completed_at=cycle_started_at,cycle_started_at=now(),next_at=now()+interval '1 minute',
        last_full_at=CASE WHEN full_scan THEN now() ELSE last_full_at END,
        generation=generation+CASE WHEN NOT full_scan AND last_full_at<now()-interval '6 hours' THEN 1 ELSE 0 END,
        full_scan=NOT full_scan AND last_full_at<now()-interval '6 hours' WHERE tenant_id=$1`,[tenantId]);
    }
    return {more:rows.length===size};
  });
}

export async function indexedCard(db:EntityManager,tenantId:number,uid:string){
  // 最近一轮完整同步后才允许按本地命中拦截，未命中时由分号事务复核同步状态和预留余量。
  return db.query(`SELECT person_no AS "personNo",person_name AS "personName",issued_at AS "issuedAt"
    FROM access_card_legacy_index i JOIN access_card_index_sync s USING(tenant_id)
    WHERE i.tenant_id=$1 AND i.uid=$2 AND s.last_full_at IS NOT NULL
    AND s.last_completed_at>now()-interval '5 minutes' ORDER BY i.source_id DESC LIMIT 20`,[tenantId,uid]);
}
