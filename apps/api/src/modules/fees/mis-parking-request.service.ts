import { parkingStageFields } from './parking-receipts';
import { AccessCardIssuanceService } from '../access-card-issuance/access-card-issuance.service';
import { parkingDownloadsCovered } from '../access-card-issuance/parking-history.util';
import { parkingExactFieldValue } from '../access-card-issuance/parking-query-history';
import { parkingPlateFromFields } from '../access-card-issuance/parking-query.util';
import { misParkingPeriod } from './mis-parking-period';
import { parkingDatabase } from './mis-parking-target';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource, EntityManager } from 'typeorm';
import { AuthUser } from '../../common/current-user.decorator';
import { AccessService, ResolvedAccess } from '../access/access.service';
import { scopeCommunityIds } from '../access/scope.util';
import { resolveMisCollector } from './mis-collector.util';
import { MisFeesService } from './mis-fees.service';
import { MisPostingConnector } from './mis-posting.connector';
import { ParkingGeneration, ParkingQuoteChanged } from './mis-parking-generation';

export interface ParkingRequestInput {houseId:number;feeCode:'04'|'14';registrationId:string;plate:string;first:string;months:number;paidMonths?:number;requestKey:string;amountCents:number}

const pendingParkingStates = "state IN ('review','queued','ready','paid','generation_failed','payment_review')";

@Injectable()
export class ParkingRequestService {
  constructor(private db:DataSource, private source:MisFeesService, private writer:MisPostingConnector, private access:AccessService,private parking:AccessCardIssuanceService){}
  private enabled(){return process.env.MIS_PARKING_GENERATION_MODE==='on'&&process.env.MIS_POSTING_MODE==='on';}
  private async notify(m:EntityManager,tenant:number,users:number[],id:string,title:string,event:string){
    for(const receiver of users) await m.query(`INSERT INTO notifications(tenant_id,receiver_id,channel,event_key,title,payload,status)
      VALUES($1,$2,'in_app',$3,$4,$5::jsonb,'sent')`,[tenant,receiver,'parking.'+event,title,JSON.stringify({parkingRequestId:id})]);
  }
  private async reviewers(tenant:number,community:number){
    const [office]=await this.db.query('SELECT office_id FROM communities WHERE id=$1 AND tenant_id=$2',[community,tenant]);
    if(!office?.office_id)return [];
    const groups=await Promise.all(['app:approve-business-manager','app:approve-manager'].map(key=>this.access.userIdsWithPermission(tenant,key,'edit')));
    const ids=[...new Set(groups.flat())];
    return [...(await this.access.filterUsersCoveringOffice(tenant,ids,office.office_id)).keys()];
  }
  async visible(user:AuthUser,access:ResolvedAccess,id?:string,pending=false){
    if(!user.tenantId||!access)throw new ForbiddenException();
    const scope=scopeCommunityIds(access);
    if(id && !/^[1-9]\d{0,17}$/.test(id))throw new BadRequestException('无效办理单号');
    const rows=await this.db.query(`SELECT ${parkingStageFields},
      (SELECT u.name FROM users u WHERE u.tenant_id=r.tenant_id AND u.id=r.created_by) AS "applicantName",
      (SELECT COALESCE(NULLIF(t.snapshot#>>'{mis,command,collectorName}',''),u.name) FROM business_transactions t
        LEFT JOIN users u ON u.tenant_id=t.tenant_id AND u.id=t.created_by WHERE t.tenant_id=r.tenant_id AND t.id=r.posting_id) AS "cashierName",
      (SELECT t.created_at FROM business_transactions t WHERE t.tenant_id=r.tenant_id AND t.id=r.posting_id) AS "paidAt",
      (SELECT COALESCE(t.snapshot#>>'{mis,finishedAt}',t.snapshot#>>'{mis,writeFinishedAt}') FROM business_transactions t WHERE t.tenant_id=r.tenant_id AND t.id=r.posting_id) AS "misFinishedAt",
      (SELECT t.status FROM business_transactions t WHERE t.tenant_id=r.tenant_id AND t.id=r.posting_id AND t.service_type='mis_berth') AS "paidStatus",
      (SELECT t.external_sync_status FROM business_transactions t WHERE t.tenant_id=r.tenant_id AND t.id=r.posting_id AND t.service_type='mis_berth') AS "misStatus",
      posting_id,operation_id,created_by,id,house_id,community_id,registration_id,fee_code,plate,first_month,last_month,state,
      command->'renewal' AS renewal,command->'decision' AS pricing,command->>'spaceNo' AS space_no,command->>'garageCode' AS garage_code,command->>'amountCents' AS amount_cents,decision_note,decision_at,created_at,updated_at,bills,last_error,
      CASE WHEN state='payment_review' AND command->>'failureStage'='renewal'
        AND (last_error LIKE '现场到期日%未重复续期%' OR last_error LIKE '现场有效期已%') THEN (
          SELECT t.id FROM business_transactions t WHERE t.tenant_id=r.tenant_id AND t.community_id=r.community_id
          AND t.id<>r.posting_id AND t.service_type='parking_monthly' AND t.status='paid' AND t.amount_cents>0
          AND NOT (t.snapshot ? 'reversedByTxnNo') AND t.snapshot#>>'{parking,plate}'=r.plate
          AND to_char(t.start_date,'YYYYMM')<=r.last_month AND to_char(t.end_date,'YYYYMM')>=r.first_month
          ORDER BY t.id DESC LIMIT 1) END AS "overlapTxnId",
      CASE WHEN state='ready' THEN EXISTS(SELECT 1 FROM business_transactions t WHERE t.tenant_id=r.tenant_id AND t.house_id=r.house_id
        AND t.community_id=r.community_id AND t.service_type='parking_monthly' AND t.status='paid' AND t.amount_cents>0
        AND NOT (t.snapshot ? 'reversedByTxnNo') AND t.snapshot#>>'{parking,plate}'=r.plate
        AND to_char(t.start_date,'YYYYMM')<=r.last_month AND to_char(t.end_date,'YYYYMM')>=r.first_month) ELSE false END AS parking_paid
      FROM mis_parking_requests r
      WHERE tenant_id=$1 AND ($2::integer[] IS NULL OR community_id=ANY($2)) AND ($3::bigint IS NULL OR id=$3)
      AND ($4=false OR ${pendingParkingStates}) ORDER BY updated_at DESC,id DESC LIMIT CASE WHEN $4 THEN NULL ELSE 150 END`,[user.tenantId,scope,id??null,pending&&!id]);
    return this.filterVisible(rows, user, access, pending);
  }

  async pendingCount(user:AuthUser, access:ResolvedAccess): Promise<number> {
    if (!user.tenantId || !access) throw new ForbiddenException();
    const scope = scopeCommunityIds(access);
    if (scope && !scope.length) return 0;
    const groups = await this.db.query(`SELECT community_id,state,created_by,count(*)::int AS total
      FROM mis_parking_requests WHERE tenant_id=$1 AND ($2::int[] IS NULL OR community_id=ANY($2))
      AND ${pendingParkingStates} GROUP BY community_id,state,created_by`, [user.tenantId, scope]);
    const rows = await this.filterVisible(groups, user, access, true);
    return rows.reduce((sum, row) => sum + row.total, 0);
  }

  private async filterVisible(rows:any[],user:AuthUser,access:ResolvedAccess,pending:boolean){
    if (!user.tenantId) throw new ForbiddenException();
    const managed=new Set<number>();
    const needsReview = rows.filter(r => pending && r.state === 'review' ||
      !access.pages?.fees?.view && r.created_by !== user.id);
    for(const community of new Set<number>(needsReview.map(r=>r.community_id))){
      if((pending||!access.pages?.fees?.view)&& (await this.reviewers(user.tenantId,community)).includes(user.id))managed.add(community);
    }
    return rows.filter((r:any)=>pending && r.state==='review' ? managed.has(r.community_id) : access.pages?.fees?.view||r.created_by===user.id||managed.has(r.community_id));
  }
  async submit(dto:ParkingRequestInput,user:AuthUser,access:ResolvedAccess) {
    if(!this.enabled())throw new ServiceUnavailableException('停车应收生成尚未启用');
    if(!dto||!/^([a-f0-9]{8})-([a-f0-9]{4})-([a-f0-9]{4})-([a-f0-9]{4})-([a-f0-9]{12})$/i.test(dto.requestKey)||
      !Number.isSafeInteger(dto.amountCents)||dto.amountCents<0||
      (dto.paidMonths!==undefined&&(!Number.isInteger(dto.paidMonths)||dto.paidMonths<1||dto.paidMonths>dto.months)))
      throw new BadRequestException('停车收费参数有误');
    const source=await this.source.parkingRegistrations(dto.houseId,dto.feeCode,user,access);
    const registration=source.registrations.find((r:any)=>r.registrationId===dto.registrationId);
    if(!registration||!dto.plate||registration.boundPlate!==dto.plate)throw new ConflictException('车位绑定已变更');
    let database;
    try{database=parkingDatabase(registration.officeCode,registration.garageCode,dto.feeCode);}
    catch{throw new BadRequestException('所选车库尚未配置该费项的车牌续期目标');}
    const special=dto.paidMonths!==undefined;
    const quote=await this.source.previewParkingMonths(dto.houseId,dto.registrationId,dto.feeCode,dto.first,dto.months,user,access,dto.paidMonths);
    const amount=quote.inventory.reduce((sum,r)=>sum+r.collectCents,0);
    if(!quote.inventory.some(r=>r.action!=='paid')||amount!==dto.amountCents)throw new ConflictException('应收金额或缴费状态已变化，请刷新');
    const config=process.env.MIS_POSTING_MAPPING;
    const maps=['cash','wechat','alipay','bank','card','other'].flatMap(method=>{
      try{return [resolveMisCollector(config,user.tenantId!,user.id,method)];}catch{return [];}
    });
    if(!maps.length)throw new ConflictException('当前收银员没有可用的一通 MIS 收款映射');
    const command:ParkingGeneration={registrationId:dto.registrationId,ownerId:registration.ownerId,office:registration.officeCode,
      feeCode:dto.feeCode,first:dto.first,months:dto.months,decision:special?{kind:'adjusted',paidMonths:dto.paidMonths!}:{kind:'ordinary',firstCar:source.firstPlate===dto.plate},
      operatorId:maps[0].collectorId,operatorName:maps[0].collectorName,
      quotedCents:Object.fromEntries(quote.inventory.filter(b=>b.action!=='paid').map(b=>[b.period,b.collectCents]))};
    const id=await this.db.transaction(async m=>{
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))',[user.tenantId+':parking:'+dto.registrationId]);
      const [prior]=await m.query('SELECT * FROM mis_parking_requests WHERE tenant_id=$1 AND request_key=$2',[user.tenantId,dto.requestKey]);
      if(prior){
        if(prior.created_by!==user.id||prior.house_id!==dto.houseId||prior.plate!==dto.plate||
          prior.registration_id!==dto.registrationId||prior.fee_code!==dto.feeCode||prior.first_month!==dto.first||prior.last_month!==quote.end||
          prior.command.decision.kind!==command.decision.kind||prior.command.decision.paidMonths!==dto.paidMonths)
          throw new ConflictException('申请标识已用于其他办理');
        return prior.id;
      }
      const active=await m.query(`SELECT id FROM mis_parking_requests WHERE tenant_id=$1 AND registration_id=$2 AND fee_code=$3
        AND first_month <= $4 AND last_month >= $5 AND state NOT IN ('rejected','quote_changed')`,[user.tenantId,dto.registrationId,dto.feeCode,quote.end,dto.first]);
      if(active.length)throw new ConflictException('所选月份已有办理记录，请查看原申请');
      const [binding]=await m.query('SELECT plate FROM mis_parking_bindings WHERE tenant_id=$1 AND house_id=$2 AND registration_id=$3 FOR UPDATE',[user.tenantId,dto.houseId,dto.registrationId]);
      if(binding?.plate!==dto.plate)throw new ConflictException('请刷新车位绑定');
      const [row]=await m.query(`INSERT INTO mis_parking_requests(tenant_id,house_id,community_id,registration_id,fee_code,plate,first_month,last_month,request_key,created_by,state,command)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,[user.tenantId,dto.houseId,source.communityId,dto.registrationId,dto.feeCode,dto.plate,dto.first,quote.end,dto.requestKey,user.id,'queued',{...command,
        ...(special?{adjustment:{recordedBy:user.id,recordedAt:new Date().toISOString(),months:dto.months,paidMonths:dto.paidMonths,
          coveredMonths:quote.coveredMonths,amountCents:amount}}:{}),database,amountCents:amount,garageCode:registration.garageCode,spaceNo:registration.spaceNo}]);
      return row.id;
    });
    await this.generate(id);
    return (await this.visible(user,access,id))[0];
  }
  async decide(id:string,approve:boolean,note:string,user:AuthUser,access:ResolvedAccess){
    const [row]=await this.visible(user,access,id);
    if(!row||!(await this.reviewers(user.tenantId!,row.community_id)).includes(user.id))throw new ForbiddenException('需要本管理处停车特批审批权限');
    if(typeof approve!=='boolean'||(note!=null&&typeof note!=='string'))throw new BadRequestException('审批内容无效');
    await this.db.transaction(async m=>{
      const [updated]=await m.query(`WITH changed AS (UPDATE mis_parking_requests SET state=$1,decision_by=$2,decision_at=now(),
        updated_at=now(),decision_note=$3 WHERE id=$4 AND tenant_id=$5 AND state='review' RETURNING created_by) SELECT * FROM changed`,
        [approve?'queued':'rejected',user.id,note?.trim().slice(0,300)||null,id,user.tenantId]);
      if(!updated)throw new ConflictException('申请已处理，请刷新');
      if(!approve)await this.notify(m,user.tenantId!,[updated.created_by],id,'停车特批已驳回并撤销 · '+row.plate,'rejected');
    });
    if(approve)await this.generate(id);
    return (await this.visible(user,access,id))[0];
  }
  async retry(id:string,user:AuthUser,access:ResolvedAccess,input?:{stage?:string;token?:string}){
    if(!this.enabled())throw new ServiceUnavailableException('停车写入尚未开启');
    const [row]=await this.visible(user,access,id);
    if(!row)throw new ForbiddenException('超出管理处范围');
    if(row.state==='generation_failed'&&!input?.stage){
      await this.db.query("UPDATE mis_parking_requests SET state='queued',last_error=NULL WHERE tenant_id=$1 AND id=$2 AND state='generation_failed'",[user.tenantId,id]);
      await this.generate(id);
    }else{
      const stage=input?.stage;
      if(row.state!=='payment_review'||!stage||!['renewal','download','mis'].includes(stage)||
         stage!==row.failureStage||!input?.token||input.token!==row.retryToken||
         row.paidStatus!=='paid'||row.misStatus!=='synced')
        throw new ConflictException('原单状态或失败环节已变化，请刷新核对，不要重复办理');
      // 使用失败时的版本抢占一次，旧页面不能重试下一次失败。此入口没有收款或销账命令。
      const [claimed]=await this.db.query(`WITH changed AS (
        UPDATE mis_parking_requests r SET state='paid',parking_query_id=NULL,last_error=NULL,updated_at=clock_timestamp(),
          command=(command - 'failureStage') || jsonb_build_object('resumeAt',clock_timestamp()::text,'resumeStage',$4::text,
            'retryLog',coalesce(command->'retryLog','[]'::jsonb)||jsonb_build_array(jsonb_build_object(
              'at',clock_timestamp(),'by',$5::int,'stage',$4::text,'reason',last_error,'downloadId',command->>'downloadId')))
        WHERE tenant_id=$1 AND id=$2 AND state='payment_review' AND updated_at=$3::timestamptz
          AND EXISTS(SELECT 1 FROM business_transactions t WHERE t.id=r.posting_id AND t.tenant_id=r.tenant_id
            AND t.status='paid' AND t.service_type='mis_berth' AND t.external_sync_status='synced')
        RETURNING id) SELECT id FROM changed`,[user.tenantId,id,input.token,stage,user.id]);
      if(!claimed)throw new ConflictException('原单已更新，请刷新查看进度');
      await this.finishPayment(id);
    }
    return (await this.visible(user,access,id))[0];
  }
  @Cron('*/30 * * * * *')
  async sweep(){
    if(!this.enabled())return;
    const rows=await this.db.query("SELECT id FROM mis_parking_requests WHERE tenant_id=$1 AND state='queued' ORDER BY id LIMIT 10",[Number(process.env.MIS_FEES_TENANT_ID)]);
    for(const row of rows)await this.generate(row.id);
    const paid=await this.db.query("SELECT id FROM mis_parking_requests WHERE tenant_id=$1 AND state='paid' ORDER BY updated_at LIMIT 20",[Number(process.env.MIS_FEES_TENANT_ID)]);
    for(const row of paid)await this.finishPayment(row.id);
    // 只复核因有效期已覆盖而中断的原查询，绝不重新派单。
    const candidates=await this.db.query(`SELECT r.id FROM mis_parking_requests r
      JOIN business_transactions t ON t.tenant_id=r.tenant_id AND t.id=r.posting_id
      WHERE r.tenant_id=$1 AND r.state='payment_review' AND r.operation_id IS NULL AND r.parking_query_id IS NOT NULL
        AND r.command->>'failureStage'='renewal' AND r.command ? 'renewal'
        AND (r.last_error LIKE '现场到期日%未重复续期%' OR r.last_error LIKE '现场有效期已%')
        AND t.status='paid' AND t.service_type='mis_berth' AND t.external_sync_status='synced'
        AND NOT (t.snapshot ? 'reversedByTxnNo')
      ORDER BY r.id`,[Number(process.env.MIS_FEES_TENANT_ID)]);
    for(const row of candidates)await this.finishPayment(row.id,true);
  }
  // 优先沿用同收款的真实回执。其他流水不能冒充本单的设备任务。
  private async reuseReceipt(m:EntityManager, row:{id:string;tenant_id:number;posting_id:number;txn_no:string;plate:string;command:{database:string}},
    issue:string, target:string, effective:string|null|undefined) {
    if (!row.txn_no || !effective) return false;
    const ops=await m.query(`SELECT id,kind,status,payload,result,updated_at FROM parking_operations
      WHERE tenant_id=$1 AND database=$2 AND source_record_id=$3
        AND kind IN ('renew_vehicle','download_vehicle','change_plate','delete_vehicle','update_garages','add_vehicle')
      ORDER BY id DESC LIMIT 2`,[row.tenant_id,row.command.database,issue]);
    const [device,renewal]=ops;
    if(device?.kind!=='download_vehicle'||renewal?.kind!=='renew_vehicle')return false;
    for(const op of ops){
      const proof=op.result;
      if(op.status!=='completed'||op.payload?.businessTxnNo!==row.txn_no||op.payload?.plate!==row.plate||
        op.payload.endDate!==target||proof?.verified!==true||proof.plate!==row.plate||String(proof.issueId)!==issue||
        proof.endDate!==target||proof.effective!==effective)return false;
    }
    const proof=device.result;
    if(proof.deviceVerification!=='confirmed'||proof.channelEvidenceVersion!==1||
      !parkingDownloadsCovered(row.command.database,effective,proof.download))return false;
    const renewed={operationId:renewal.id,plate:row.plate,issue,target,effective,at:renewal.updated_at};
    const receiptReuse={at:new Date().toISOString(),postingId:row.posting_id,operationId:renewal.id,
      downloadId:device.id,issue,target,reason:'同一收款原单已续期且设备回执完整，未重复办理'};
    await m.query(`UPDATE mis_parking_requests SET state='synced',operation_id=$3,updated_at=clock_timestamp(),last_error=NULL,
      command=(command-'failureStage'-'resumeAt'-'resumeStage') || $4::jsonb
      WHERE tenant_id=$1 AND id=$2 AND state IN ('paid','payment_review')`,
      [row.tenant_id,row.id,renewal.id,JSON.stringify({renewed,downloadId:device.id,downloadedAt:device.updated_at,receiptReuse})]);
    return true;
  }

  private async finishPayment(id:string, proofOnly=false){
    await this.db.transaction(async m=>{
      const [row]=await m.query(`SELECT r.*,t.amount_cents,t.snapshot,t.txn_no,t.created_by AS cashier,t.external_sync_status
        FROM mis_parking_requests r JOIN business_transactions t ON t.id=r.posting_id AND t.tenant_id=r.tenant_id
        WHERE r.id=$1 AND r.state=$2 AND t.status='paid' AND t.service_type='mis_berth'
          AND r.tenant_id=$3 AND NOT (t.snapshot ? 'reversedByTxnNo') FOR UPDATE OF r,t SKIP LOCKED`,
          [id,proofOnly?'payment_review':'paid',Number(process.env.MIS_FEES_TENANT_ID)]);
      if(!row)return;
      if(proofOnly && (row.operation_id||!row.parking_query_id||!row.command.renewal||row.command.failureStage!=='renewal'))return;
      if(!proofOnly)await m.query('UPDATE mis_parking_requests SET updated_at=now() WHERE id=$1',[id]);
      if(['mis_queued','mis_checking','mis_unknown','mis_running'].includes(row.external_sync_status))return;
      const user={id:row.cashier,tenantId:row.tenant_id} as AuthUser;
      let stage:'mis'|'renewal'|'download'='mis';
      try {
        if(row.external_sync_status!=='synced')throw new Error('MIS 收款待核对');
        const expected=row.bills.filter((b:any)=>b.action==='reuse');
        const posted=row.snapshot?.mis?.command;
        if(!posted||posted.bills.length!==expected.length||expected.some((b:any)=>!posted.bills.some((p:any)=>
          p.id===b.billId&&p.period===b.period&&p.feeCode===row.fee_code&&p.amountCents===b.collectCents))||
          expected.reduce((sum:number,b:any)=>sum+b.collectCents,0)!==row.amount_cents)
          throw new Error('PMS 实收与 MIS 原凭证账单不一致');
        const target=row.command.renewal?.endDate??misParkingPeriod(row.first_month,row.command.months,row.command.decision).endDate;
        const deviceOnly=row.command.resumeStage==='download';
        stage=deviceOnly||row.command.renewed||row.command.downloadId?'download':'renewal';
        if(stage==='download'&&!row.operation_id)throw new Error('缺少原续期任务，已停止下发');
        if(row.operation_id){
          const saved=row.command.renewed;
          if(saved&&(saved.operationId!==row.operation_id||saved.plate!==row.plate||saved.target!==target||!saved.issue))
            throw new Error('原续期回执与目标不一致，已停止下发');
          let issue=saved?.issue,effective=saved?.effective,renewedAt=saved?.at;
          if(!saved){
            const op=await this.parking.getParkingOperation(row.operation_id,user);
            if(op.status==='pending'||op.status==='running')return;
            issue=op.sourceRecordId;
            if (!issue || op.payload.plate!==row.plate) throw new Error('原任务与车牌档案不一致，请核对原单编号');
            effective=op.result?.effective;
            renewedAt=op.completedAt;
            if(op.status!=='completed'||op.result?.endDate!==target||op.result?.plate!==row.plate){
              if(!row.command.resumeAt)throw new Error(`续期任务 #${op.id}：${op.error || '日期回读未确认'}，请核对车辆后继续原单`);
              if(!row.parking_query_id){
                const q=await this.parking.createParkingQuery({term:row.plate,database:row.command.database},user);
                await m.query('UPDATE mis_parking_requests SET parking_query_id=$1 WHERE id=$2',[q.id,id]);return;
              }
              const q=await this.parking.getParkingQuery(row.parking_query_id,user);
              if(q.status==='pending'||q.status==='running')return;
              const found=q.rows.filter(v=>v.database===row.command.database&&parkingPlateFromFields(v.fields)===row.plate);
              const actual=found.length===1?parkingExactFieldValue(found[0].fields,['End_Time'])?.slice(0,10):null;
              if(stage==='renewal' && row.command.resumeStage==='renewal' && q.status==='completed' && q.term===row.plate && actual && actual<target && parkingExactFieldValue(found[0].fields,['P_id'])===String(issue) &&
                 await this.parking.resumeOriginalRenewal(op.id,row.tenant_id,String(issue),row.plate,actual,target,row.command.resumeAt,row.cashier,m))return;
              if(q.status!=='completed'||q.term!==row.plate||found.length!==1||parkingExactFieldValue(found[0].fields,['P_id'])!==String(issue)
                || parkingExactFieldValue(found[0].fields,['End_Time'])?.slice(0,10)!==target)
                throw new Error(`请核对原车辆编号 ${issue} 和目标到期日 ${target}，再继续原单`);
              effective=parkingExactFieldValue(found[0].fields,['P_Effective']);
              renewedAt=q.completedAt;
            }
          }
          stage='download';
          if(!saved){
            const proof={operationId:row.operation_id,plate:row.plate,issue,target,effective,at:renewedAt??new Date().toISOString()};
            await m.query("UPDATE mis_parking_requests SET command=jsonb_set(command,'{renewed}',$1::jsonb) WHERE id=$2",[JSON.stringify(proof),id]);
          }
          if(!row.command.downloadId){
            const task=await this.parking.createParkingOperation({database:row.command.database,kind:'download_vehicle',sourceRecordId:issue,
              idempotencyKey:`mis-parking:${id}:download:${row.command.resumeAt || 'first'}`,payload:{plate:row.plate,endDate:target,
                ...(effective?{effective}:{}),businessTxnNo:row.txn_no,selectiveDownload:!!row.command.resumeAt}},user,undefined,false,m);
            await m.query("UPDATE mis_parking_requests SET command=command || jsonb_build_object('downloadId',$1::int,'downloadAttempt', $2::text) WHERE id=$3",[task.id,row.command.resumeAt || 'first',id]);return;
          }
          const download=await this.parking.getParkingOperation(row.command.downloadId,user);
          if(['pending','running'].includes(download.status))return;
          const proof=download.result;
          if(download.status!=='completed'||proof?.verified!==true||proof.deviceVerification!=='confirmed'||proof.channelEvidenceVersion!==1||
            proof.plate!==row.plate||String(proof.issueId)!==issue||proof.endDate!==target||(effective&&effective!==proof.effective)||
            !parkingDownloadsCovered(row.command.database,proof.effective,proof.download)){
            if(deviceOnly && row.command.resumeAt && row.command.resumeAt!==row.command.downloadAttempt){
              await m.query("UPDATE mis_parking_requests SET command=command - 'downloadId' WHERE id=$1",[id]);return;
            }
            throw new Error(`到期日已确认，设备任务 #${download.id} 缺少逐机回执。请检查下载服务后继续，已收款项和已确认通道会保留`);
          }
          await m.query(`UPDATE mis_parking_requests SET state='synced',updated_at=clock_timestamp(),last_error=NULL,
            command=command||jsonb_build_object('downloadedAt',COALESCE($2::timestamptz,clock_timestamp())) WHERE id=$1`,[id,download.completedAt??null]);
          await this.notify(m,row.tenant_id,[row.cashier],id,'停车收款已核对，车牌已续至 '+target+' · '+row.plate,'synced');
          return;
        }
        if(!row.parking_query_id){
          stage='mis';
          if((await this.writer.inspect(posted)).state!=='synced')throw new Error('一通 MIS 原收款凭证回读不一致');
          stage='renewal';
          const query=await this.parking.createParkingQuery({term:row.plate,database:row.command.database},user);
          await m.query('UPDATE mis_parking_requests SET parking_query_id=$1 WHERE id=$2',[query.id,id]);
          return;
        }
        const query=await this.parking.getParkingQuery(row.parking_query_id,user);
        if(query.status==='pending'||query.status==='running')return;
        const vehicles=query.rows.filter(v=>v.database===row.command.database&&parkingPlateFromFields(v.fields)===row.plate);
        if(query.status!=='completed'||query.term!==row.plate||vehicles.length!==1)throw new Error('未查到唯一的现场车牌档案');
        const sourceId=parkingExactFieldValue(vehicles[0].fields,['P_id']);
        if(!sourceId||!/^\d+$/.test(sourceId))throw new Error('旧停车系统车辆档案编号无效');
        const previous=parkingExactFieldValue(vehicles[0].fields,['End_Time','EndDate','ExpireDate']);
        if(row.command.renewal){
          const [binding]=await m.query('SELECT plate FROM mis_parking_bindings WHERE tenant_id=$1 AND house_id=$2 AND registration_id=$3 FOR UPDATE',[row.tenant_id,row.house_id,row.registration_id]);
          if(binding?.plate!==row.plate)throw new Error('车牌绑定已变化，请核对原收费记录');
          const actual=previous?.slice(0,10);
          if(!actual||!/^\d{4}-\d{2}-\d{2}$/.test(actual)||!Number.isFinite(Date.parse(actual))||
             new Date(actual).toISOString().slice(0,10)!==actual)throw new Error('未读到现场到期日，请核对车辆档案，未执行续期');
          if(actual>=target){
            const effective=parkingExactFieldValue(vehicles[0].fields,['P_Effective']);
            const downloaded=parkingExactFieldValue(vehicles[0].fields,['P_Download']);
            if(actual===target && query.term===row.plate && !row.snapshot?.reversedByTxnNo &&
               (!downloaded || parkingDownloadsCovered(row.command.database,effective,downloaded)) &&
               await this.reuseReceipt(m,row,sourceId,target,effective))return;
            const fields=vehicles[0].fields;
            const channels=row.command.database==='parking1'?[5,7]:[9,11,13,15,17,19,21];
            const deviceConfirmed=parkingExactFieldValue(fields,['PmsMeta__DeviceRead'])==='v1' &&
              parkingDownloadsCovered(row.command.database,effective,downloaded) &&
              channels.filter(n=>effective?.[n-1]==='1').every(n=>parkingExactFieldValue(fields,['PmsMeta__Device'+n])==='confirmed');
            const checkedAt=query.completedAt??new Date();
            const externalRenewal={actual,target,checkedAt,deviceConfirmed,issue:sourceId,queryId:row.parking_query_id,
              postingId:row.posting_id,priorError:row.last_error,reason:'停车系统日期已在其他地方更新，未重复续期或下发'};
            await m.query(`UPDATE mis_parking_requests SET state='synced',updated_at=clock_timestamp(),last_error=NULL,
              command=(command-'failureStage'-'resumeAt'-'resumeStage')||$3::jsonb
              WHERE tenant_id=$1 AND id=$2 AND state IN ('paid','payment_review')`,
              [row.tenant_id,id,JSON.stringify({externalRenewal})]);
            return;
          }
        }
        if(proofOnly)return;
        const operation=await this.parking.createParkingOperation({database:row.command.database,kind:'renew_vehicle',sourceRecordId:sourceId,
          idempotencyKey:'mis-parking:'+row.tenant_id+':'+id,payload:{plate:row.plate,endDate:target,previousEndDate:previous?.slice(0,10)||'',
          amount:row.amount_cents/100,businessTxnNo:row.txn_no}},user,undefined,false,m);
        await m.query('UPDATE mis_parking_requests SET operation_id=$1 WHERE id=$2',[operation.id,id]);
      }catch(error){
        if(proofOnly)return;
        const message=error instanceof Error?error.message.slice(0,200):'执行结果待核对';
        await m.query("UPDATE mis_parking_requests SET state='payment_review',updated_at=clock_timestamp(),last_error=$1,command=(command - 'resumeStage' - 'resumeAt') || jsonb_build_object('failureStage',$3::text) WHERE id=$2",[message,id,stage]);
        await this.notify(m,row.tenant_id,[row.cashier],id,({mis:'一通 MIS 销账待核对',renewal:'已销账，停车续期待核对',download:'已续期，设备下发待核对'})[stage]+' · '+row.plate,'payment_review');
      }
    });
  }
  private async generate(id:string) {
    if(!this.enabled())return;
    await this.db.transaction(async m=>{
      const [row]=await m.query("SELECT * FROM mis_parking_requests WHERE id=$1 AND tenant_id=$2 AND state='queued' FOR UPDATE SKIP LOCKED",[id,Number(process.env.MIS_FEES_TENANT_ID)]);
      if(!row)return;
      let bills,state,title;
      try{
        const [bound]=await m.query('SELECT plate FROM mis_parking_bindings WHERE tenant_id=$1 AND house_id=$2 AND registration_id=$3 FOR UPDATE',[row.tenant_id,row.house_id,row.registration_id]);
        if(bound?.plate!==row.plate)throw new ConflictException('车位绑定已变更');
        bills=await this.writer.generateParking(row.command);state='ready';title='停车应收已生成，可收款';}
      catch(error){
        if(error instanceof ParkingQuoteChanged){state='quote_changed';title=error.message;}
        else {state='generation_failed';title='停车应收生成未确认，请核对原申请';}
      }
      await m.query('UPDATE mis_parking_requests SET state=$1,bills=$2,last_error=$3,updated_at=now() WHERE id=$4',
        [state,JSON.stringify(bills??null),state==='ready'?null:title,id]);
      await this.notify(m,row.tenant_id,[row.created_by],id,title+' · '+row.plate,state);
    });
  }
}
