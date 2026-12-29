import {bindHmpay} from './hmpay';
import {parkingDatabase} from './mis-parking-target';
import {misParkingPeriod} from './mis-parking-period';
import {MisMirrorService} from './mis-mirror.service';
import {compareParkingBills,checkSettlement,findSettlement,settleReceipt} from './parking-settlement';
import { parkingReceiptSql } from './parking-receipts';
import {Cron,CronExpression} from '@nestjs/schedule';
import {BadRequestException,ConflictException,ForbiddenException,Inject,Injectable,Logger,ServiceUnavailableException} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';import {Equal,Repository} from 'typeorm';import {createHash,randomUUID} from 'node:crypto';
import {BusinessTransaction} from '../../entities/business-transaction.entity';import {BusinessServiceType,BusinessTransactionStatus} from '../../common/enums';
import {AuthUser} from '../../common/current-user.decorator';import {ResolvedAccess} from '../access/access.service';import {scopeCommunityIds} from '../access/scope.util';
import {MisFeesService} from './mis-fees.service';import {resolveMisCollector} from './mis-collector.util';import {MisPostingCommand,MisPostingError,validateMisPosting} from './mis-posting.util';
export interface MisPostingContext {registrationId?:string;houseId:number;communityId:number;address:string;ownerId:string;ownerName?:string;officeCodes:string[];bills:MisPostingCommand['bills'];}
export interface CreateMisPosting {hmpayId?:string;renewalKey?:string;renewalEndDate?:string;houseId:number;billIds:string[];amountCents:number;paymentMethod:string;confirmed:boolean;idempotencyKey:string;}
@Injectable()
export class MisPostingService{
 constructor(@InjectRepository(BusinessTransaction) private readonly repo:Repository<BusinessTransaction>,@Inject(MisFeesService) private readonly reader:{parkingRegistrations?:MisFeesService["parkingRegistrations"];postingContext(houseId:number,billIds:string[],user:AuthUser,access?:ResolvedAccess):Promise<MisPostingContext>},@Inject('MIS_POSTING_CONNECTOR') private readonly connector:any,private readonly mirror?:MisMirrorService){}
 private async refreshMirror(tenant:number,command:MisPostingCommand){
  try{await this.mirror?.refreshPostedBills(tenant,command)}
  catch{new Logger(MisPostingService.name).warn('原凭证已核实，账单镜像即时刷新未完成，交由增量同步追赶')}
 }
 private sweeping=false;
 @Cron(CronExpression.EVERY_MINUTE)
 async sweep():Promise<void>{
  if(this.sweeping||process.env.MIS_POSTING_MODE!=='on')return;this.sweeping=true;
  try{
   // A dead worker may have committed MIS: only inspect its original receipt, never blindly replay.
   await this.repo.createQueryBuilder().update(BusinessTransaction).set({externalSyncStatus:'mis_unknown'}).where('service_type IN (:...kinds)',{kinds:['mis_property','mis_berth']}).andWhere('external_sync_status IN (:...states)',{states:['mis_running','mis_checking']}).andWhere('updated_at<:stale',{stale:new Date(Date.now()-5*60000)}).execute();
   // 回查失败也会更新 updated_at，按最近尝试时间轮转，避免旧凭证一直占满队列。
   const due=await this.repo.createQueryBuilder('t').select('t.id','id')
     .where('t.service_type IN (:...kinds)',{kinds:['mis_property','mis_berth']})
     .andWhere('t.status = :paid',{paid:'paid'})
     .andWhere('t.external_sync_status IN (:...states)',{states:['mis_queued','mis_unknown']})
     .orderBy('t.updated_at','ASC').addOrderBy('t.id','ASC').limit(20).getRawMany<{id:number}>();
   for(const row of due)await this.runOne(Number(row.id));
   await this.reconcilePaidParking();
  }catch{new Logger(MisPostingService.name).error('MIS队列本轮处理未完成，持久办理单已保留；请核查服务状态');}finally{this.sweeping=false;}
 }
 dispatchQueued(id:number):void{
  void this.runOne(id).then(unknown=>{
   if(unknown)setTimeout(()=>void this.runOne(id,true).catch(()=>new Logger(MisPostingService.name).warn('原凭证即时回查未完成')),2000).unref();
  }).catch(()=>new Logger(MisPostingService.name).error('即时核销未完成，原单由定时任务继续处理'));
 }
 async runOne(id:number,inspectOnly=false){
  if(process.env.MIS_POSTING_MODE!=='on')return;
  const row=await this.repo.findOne({where:{id}});if(!row||(inspectOnly&&row.externalSyncStatus!=='mis_unknown')||!['mis_property','mis_berth'].includes(row.serviceType)||row.status!=='paid'||!['mis_queued','mis_unknown'].includes(row.externalSyncStatus))return;
  const inspect=row.externalSyncStatus==='mis_unknown',claimedStatus=inspect?'mis_checking':'mis_running';
  const now=new Date().toISOString();
  const mis={...(row.snapshot.mis as any)},snapshot={...row.snapshot,mis:{...mis,runId:randomUUID(),attempts:Number(mis.attempts||0)+1,startedAt:now,finishedAt:null,action:inspect?'inspect':'post',...(!inspect?{writeStartedAt:now,writeFinishedAt:null,writeStatus:null}:{})}};
  const where={id:row.id,tenantId:row.tenantId,status:BusinessTransactionStatus.PAID,serviceType:row.serviceType,externalSyncStatus:row.externalSyncStatus,snapshot:Equal(row.snapshot)};
  const claim=await this.repo.update(where,{externalSyncStatus:claimedStatus,snapshot:snapshot as any});if(!claim.affected)return;
  let status:string,lastError:string|null=null,result:any=null;
  try{
   result=inspect?await this.connector.inspect(mis.command):await this.connector.post(mis.command);
   if(!inspect && result?.state==='synced'){
    // COMMIT 后用独立事务回查，回查异常不得改成确定失败或重新提交。
    const confirmed=await this.connector.inspect(mis.command).catch(()=>null);
    if(confirmed?.state!=='synced')throw new MisPostingError('原凭证回读未确认','unknown');
   }
   if(result?.state==='synced')status='synced';else{status=inspect?'mis_manual':'mis_unknown';lastError=inspect?'原凭证未确认销账；收款事实已保留，请核查后在原单重试，勿再次收款':'源库未给出完整核验结果，请按原凭证核查';}
  }catch(e){
   const refused=e instanceof MisPostingError&&e.state==='refused';
   status=inspect?(refused?'mis_manual':'mis_unknown'):(e as any)?.state==='unknown'?'mis_unknown':'mis_failed';
   lastError=refused?e.message+'。PMS 已登记收款，请核对原单，不要再次收款':
    status==='mis_unknown'?'MIS结果未知：系统只核查原凭证，不自动重复销账或收款':'MIS销账未完成：收款事实已保留，请核查原单后重试';
  }
  // 只有本次提交并核实的补填才记入历史。原凭证回读不冒充新写入，也不抹除既有证据。
  const finishedAt=new Date().toISOString();
  const fillHistory=Array.isArray(mis.fillHistory)?[...mis.fillHistory]:[];
  if(!inspect && status==='synced' && result?.alreadyPosted===false && result.fills?.length) {
    fillHistory.push({runId:snapshot.mis.runId,receiptNo:mis.command.receiptNo,operatorId:row.createdBy,
      startedAt:now,finishedAt,fills:result.fills});
  }
  const applied=await this.repo.update({id:row.id,tenantId:row.tenantId,externalSyncStatus:claimedStatus,snapshot:Equal(snapshot)},{externalSyncStatus:status,snapshot:{...snapshot,mis:{...snapshot.mis,lastError,result,fillHistory,finishedAt,...(!inspect?{writeFinishedAt:finishedAt,writeStatus:status}:{})}} as any});
  if(applied.affected && status==='synced')await this.refreshMirror(row.tenantId,mis.command);
  return !!applied.affected && status==='mis_unknown';
 }
 async retry(id:number,user:AuthUser,access?:ResolvedAccess){
  await this.detail(id,user,access);if(process.env.MIS_POSTING_MODE!=='on')throw new ServiceUnavailableException('MIS正式写入未启用，不会重试销账');
  const row=await this.repo.findOneByOrFail({id,tenantId:user.tenantId!});
  if(row.status!==BusinessTransactionStatus.PAID)throw new ConflictException('非已收款单，不能重试销账');
  if(row.externalSyncStatus==='mis_unknown'){await this.runOne(id);return this.detail(id,user,access);}
  if(!['mis_failed','mis_manual'].includes(row.externalSyncStatus))return this.detail(id,user,access);
  const startedAt=new Date().toISOString();
  let checked:any;try{checked=await this.connector.inspect((row.snapshot.mis as any).command);}catch(e){
   if(e instanceof MisPostingError&&e.state==='refused')throw new ConflictException(e.message+'；原收款仍保留，未重写');
   throw new ConflictException('原凭证核验未完成，不能安全重试；收款事实仍保留');
  }
  if(!['synced','unpaid'].includes(checked?.state))throw new ConflictException('原凭证核验结果不明确，不能重试');
  const next=checked.state==='synced'?'synced':'mis_queued';
  const mis=row.snapshot.mis as Record<string,unknown>;
  const verified={...mis,action:'inspect',result:checked,startedAt,finishedAt:new Date().toISOString(),
    attempts:Number(mis.attempts||0)+1,lastError:null,retryRequestedBy:user.id,retryRequestedAt:startedAt};
  await this.repo.update({id,tenantId:user.tenantId!,status:BusinessTransactionStatus.PAID,externalSyncStatus:row.externalSyncStatus,snapshot:Equal(row.snapshot)},
    {externalSyncStatus:next,snapshot:{...row.snapshot,mis:verified},updatedBy:user.id});
  if(next==='synced')await this.refreshMirror(user.tenantId!,(row.snapshot.mis as any).command);
  return this.detail(id,user,access);
 }
 async detail(id:number,user:AuthUser,access?:ResolvedAccess){
  const scope=this.scope(user,access);if(!Number.isSafeInteger(id)||id<1||id>2147483647)throw new BadRequestException('办理编号非法');
  const row=await this.repo.findOne({where:{id,tenantId:user.tenantId!}});if(!row||!['mis_property','mis_berth'].includes(row.serviceType)||scope&&(!row.communityId||!scope.includes(row.communityId)))throw new ForbiddenException('办理单不存在或不在当前数据范围');
  const parking=String(row.serviceType)==='mis_berth'?await this.repo.query(parkingReceiptSql,[row.tenantId,[row.id]]):[];
  const mis=row.snapshot.mis as any;return{parking,id:row.id,txnNo:row.txnNo,serviceType:row.serviceType,status:row.status,amountCents:row.amountCents,paymentMethod:mis?.command?.paymentMethod||row.paymentMethod,createdAt:row.createdAt,createdBy:row.createdBy,houseId:row.houseId,communityId:row.communityId,address:(row.snapshot.house as any)?.address||'',externalSyncStatus:row.externalSyncStatus,receiptNo:mis?.command?.receiptNo||null,bills:mis?.command?.bills||[],execution:{attempts:Number(mis?.attempts||0),lastError:mis?.lastError||null,startedAt:mis?.startedAt||null,finishedAt:mis?.finishedAt||null},sourceLabel:'一通MIS'};
 }
 async lookup(key:string,user:AuthUser,access?:ResolvedAccess){
  this.scope(user,access);if(typeof key!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(key))throw new BadRequestException('原办理标识非法');
  const row=await this.repo.findOne({where:{tenantId:user.tenantId!,txnNo:'MIS-'+key.toLowerCase()}});if(!row)return{found:false};if(row.createdBy!==user.id)throw new ForbiddenException('只能恢复本人原办理单');return{found:true,posting:await this.detail(row.id,user,access)};
 }
 readiness(user:AuthUser,access?:ResolvedAccess){
  const scope=this.scope(user,access);const configured=process.env.MIS_POSTING_MODE==='on'&&Number(process.env.MIS_FEES_TENANT_ID)===user.tenantId&&!!process.env.MIS_FEES_USER&&!!process.env.MIS_FEES_PASSWORD&&(!scope||scope.length>0);
  const methods=['cash','wechat','alipay','bank','card','other'].filter(method=>{try{resolveMisCollector(process.env.MIS_POSTING_MAPPING,user.tenantId!,user.id,method);return true}catch{return false}});
  return {enabled:configured&&methods.length>0,methods:configured?methods:[],sourceLabel:'一通MIS',reason:!configured?'MIS正式收款尚未启用，本页仅核对应收，请在物业系统收款':!methods.length?(this.hasCollector(user)?'当前收款员尚未配置可用的一通 MIS 收款方式，请联系管理员':'当前收款员尚未关联一通 MIS 操作员账号，请联系管理员核对账号'):'本次仍会核对源账单、本人收款映射与封帐，确认前不会登记收款'};
 }
 private hasCollector(user:AuthUser){
  try{const c=JSON.parse(process.env.MIS_POSTING_MAPPING||'{}')?.tenants?.[String(user.tenantId)]?.collectors?.[String(user.id)];return !!c?.id&&!!c?.name;}catch{return false;}
 }
 private scope(user:AuthUser,access?:ResolvedAccess){if(!user.tenantId||!access)throw new ForbiddenException('缺少公司或数据范围授权');return scopeCommunityIds(access);}
 private async checkOverlap(repo:Repository<BusinessTransaction>,user:AuthUser,billIds:string[]){
   const overlap=await repo.createQueryBuilder('t').where('t.tenant_id=:tenant',{tenant:user.tenantId}).andWhere("t.status='paid'").andWhere("EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(t.snapshot->'mis'->'command'->'bills','[]'::jsonb)) b WHERE b->>'id' = ANY(:billIds))",{billIds}).getOne();
   if(overlap)throw new ConflictException('所选账单已经登记PMS收款，请查原办理单，不要再次收款');

 }
 private async checkParking(manager:Repository<BusinessTransaction>['manager'],dto:Pick<CreateMisPosting,'houseId'|'billIds'>,command:MisPostingCommand,user:AuthUser,lock:boolean,settlement=false){
   if(process.env.MIS_PARKING_GENERATION_MODE==='on' && ['04','14'].includes(command.bills[0].feeCode)){
     const requests=await manager.query(`SELECT * FROM mis_parking_requests r WHERE tenant_id=$1 AND house_id=$2 AND state='ready'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.bills) b WHERE b->>'action'='reuse' AND b->>'billId'=ANY($3::text[]))${lock?' FOR UPDATE':''}`,
       [user.tenantId,dto.houseId,dto.billIds]);
     if(requests.length){
       const request=requests[0];
       const partial=!settlement&&request.registration_id&&request.command?.database;
       const expected=request.bills.filter((b:{action:string;billId:string})=>b.action==='reuse'&&(!partial||dto.billIds.includes(b.billId)));
       if(requests.length!==1||expected.length!==dto.billIds.length||expected.some((b:{billId:string;collectCents:number})=>
           !command.bills.some(row=>row.id===b.billId && row.amountCents===b.collectCents && row.feeCode===request.fee_code && (!partial||row.period===(b as any).period))))
         throw new ConflictException('请按同一停车续费申请核对并收齐对应的月账单');
       const [binding]=await manager.query(`SELECT plate FROM mis_parking_bindings WHERE tenant_id=$1 AND house_id=$2 AND registration_id=$3${lock?' FOR UPDATE':''}`,
         [user.tenantId,dto.houseId,request.registration_id]);
       if(binding?.plate!==request.plate)throw new ConflictException('车牌绑定已变化，请核对原申请');
       if(!settlement&&(request.posting_id||await findSettlement(manager,user.tenantId!,dto.houseId,dto.billIds)))
         throw new ConflictException('已有停车收款，请刷新并核对原单补销账，禁止重复收款和续期');
       const remaining=request.bills.filter((b:{action:string;billId:string})=>b.action==='reuse'&&!dto.billIds.includes(b.billId));
       return {...request,remaining};
     }
   }
   return null;
 }
 // 续期只取已核实的登记及车牌。日期不参与 MIS 账单金额、账期和凭证计算。
 private async renewalPlan(manager:Repository<BusinessTransaction>['manager'],dto:Pick<CreateMisPosting,'houseId'|'billIds'>,
   context:MisPostingContext,command:MisPostingCommand,user:AuthUser,lock:boolean,registration?:any){
   const ready=await this.checkParking(manager,dto,command,user,lock);
   const fee=command.bills[0].feeCode;
   if(process.env.MIS_PARKING_GENERATION_MODE!=='on'||!['04','14'].includes(fee))return;
   if(command.bills.some(b=>b.feeCode!==fee))throw new ConflictException('不同停车费项请分别核对，未登记收款');
   const periods=command.bills.map(b=>b.period).sort();
   const first=periods[0],last=periods[periods.length-1];
   const registrationId=ready?.registration_id??context.registrationId;
   let plate=ready?.plate,database=ready?.command?.database;
   if(ready){
     if(context.registrationId!==undefined&&context.registrationId!==registrationId)
       throw new ConflictException('账单车位登记发生变化，未登记收款');
   }else{
     if(!registration?.boundPlate||!registrationId)return;
     try{database=parkingDatabase(registration.officeCode,registration.garageCode,fee)}catch{return}
     const [binding]=await manager.query('SELECT plate FROM mis_parking_bindings WHERE tenant_id=$1 AND house_id=$2 AND registration_id=$3'+(lock?' FOR UPDATE':''),
       [user.tenantId,dto.houseId,registrationId]);
     if(binding?.plate!==registration.boundPlate)throw new ConflictException('车牌绑定已变化，未登记收款');
     plate=binding.plate;
     const prior=await manager.query(`SELECT id FROM business_transactions WHERE tenant_id=$1 AND house_id=$2 AND service_type='parking_monthly'
       AND status='paid' AND amount_cents>0 AND NOT (snapshot ? 'reversedByTxnNo') AND snapshot#>>'{parking,plate}'=$3
       AND to_char(start_date,'YYYYMM')<=$4 AND to_char(end_date,'YYYYMM')>=$5 LIMIT 1`,[user.tenantId,dto.houseId,plate,last,first]);
     if(prior.length)throw new ConflictException('相同车牌和账期已有停车收款，请核对原单，未登记收款');
   }
   const endDate=misParkingPeriod(last,1,{kind:'ordinary',firstCar:false}).endDate;
   const key=createHash('sha256').update(JSON.stringify([user.tenantId,dto.houseId,fee,registrationId,plate,database,endDate,ready?.id,[...dto.billIds].sort()])).digest('hex');
   return {ready,registrationId,plate,database,first,last,view:{key,plate,endDate}};
 }
 private async registration(context:MisPostingContext,user:AuthUser,access?:ResolvedAccess){
   const fee=context.bills[0].feeCode;
   if(!context.registrationId||!['04','14'].includes(fee)||process.env.MIS_PARKING_GENERATION_MODE!=='on')return;
   const data=await this.reader.parkingRegistrations?.(context.houseId,fee,user,access);
   return data?.registrations.find((r:any)=>r.registrationId===context.registrationId&&r.ownerId===context.ownerId);
 }
 private async prepare(dto:Omit<CreateMisPosting,'confirmed'|'idempotencyKey'>,user:AuthUser,access:ResolvedAccess|undefined,receiptNo:string){
  const scope=this.scope(user,access);
  let collector:ReturnType<typeof resolveMisCollector>;try{collector=resolveMisCollector(process.env.MIS_POSTING_MAPPING,user.tenantId!,user.id,dto.paymentMethod);}catch{throw new BadRequestException('MIS实际收款人或收款方式映射未核实，请先完成本人映射；未登记收款');}
  const context=await this.reader.postingContext(dto.houseId,dto.billIds,user,access);
  if(context.houseId!==dto.houseId||scope&&!scope.includes(context.communityId))throw new ForbiddenException('该住户不在收款授权范围');
  const command:MisPostingCommand={ownerId:context.ownerId,officeCodes:context.officeCodes,receiptNo,paidDate:new Date(Date.now()+8*3600000).toISOString().slice(0,10).replace(/-/g,''),...collector,bills:context.bills};
  let amount:number;
  try{amount=validateMisPosting(command)}catch(e){throw new ConflictException((e as Error).message+'；PMS 未登记本次收款')}
  if(amount!==dto.amountCents||context.bills.length!==dto.billIds.length||context.bills.some(b=>!dto.billIds.includes(b.id)))throw new ConflictException('MIS金额或账单已变化，请重新核对，未登记收款');

  let result;
  try{result=await this.connector.inspect(command);}
  catch(err){
   if(err instanceof MisPostingError && err.state!=='unknown')throw new ConflictException(err.message+'；PMS 未登记本次收款');
   throw new ServiceUnavailableException('一通 MIS 核验未完成，请稍后重新核验；PMS 未登记本次收款');
  }
  if(result?.state!=='unpaid')throw new ConflictException('原MIS凭证已有销账结果或核验未完成，请核实原办理单；未登记新收款');
  return {context,command,amount,collectorPrefilled:!!result.collectorPrefilled,collectorChanged:!!result.collectorChanged};
 }
 private async parkingMatch(dto:Pick<CreateMisPosting,'houseId'|'billIds'|'amountCents'>,user:AuthUser,access?:ResolvedAccess){
  const scope=this.scope(user,access);
  const row=await findSettlement(this.repo.manager,user.tenantId!,dto.houseId,dto.billIds);
  if(!row)return null;
  if(scope&&!scope.includes(row.community_id))throw new ForbiddenException('停车原单不在管理范围');
  checkSettlement(row,dto.billIds,dto.amountCents);
  return row;
 }

 async readParkingBills(requestId:string,user:AuthUser,access:ResolvedAccess){
  const scope=this.scope(user,access);
  if(!/^[1-9]\d{0,17}$/.test(requestId))throw new BadRequestException('申请编号无效');
  const [request]=await this.repo.query("SELECT house_id,community_id,bills,command->>'amountCents' AS amount FROM mis_parking_requests WHERE tenant_id=$1 AND id=$2 AND state='ready'",[user.tenantId,requestId]);
  if(!request||scope&&!scope.includes(request.community_id))throw new ForbiddenException('申请已处理或不在管理范围');
  const billIds=request.bills.filter((b:any)=>b.action==='reuse').map((b:any)=>b.billId);
  const r=await this.parkingMatch({houseId:request.house_id,billIds,amountCents:Number(request.amount)},user,access);
  if(!r||r.id!==requestId)throw new ConflictException('没有唯一可匹配的停车原单');
  let mapping;
  try{mapping=resolveMisCollector(process.env.MIS_POSTING_MAPPING,user.tenantId!,r.cashier,r.method)}
  catch{throw new ConflictException('请核对原收款人及收款方式映射')}
  const command:MisPostingCommand=r.snapshot.parkingMis?.command??{
    ...mapping,ownerId:r.command.ownerId!,officeCodes:[r.command.office],paidDate:r.collected,
    receiptNo:'PMS:'+r.original.toString(36).toUpperCase(),
    bills:r.bills.filter(b=>b.action==='reuse').map(b=>({id:b.billId,period:b.period,feeCode:r.fee_code,amountCents:b.collectCents}))};
  let rows;
  try{rows=await this.connector.readParkingBills(command)}
  catch{throw new ServiceUnavailableException('一通 MIS 读取失败，请稍后重新核对')}
  return {original:r.original,bills:compareParkingBills(command,rows)};
 }

 // 旧 MIS 可能只留有收款人和方式名称。只归档已缴申请，不补写凭证或修改收款。
 private legacyCursor='0';
 async reconcilePaidParking(){
  const tenant=Number(process.env.MIS_FEES_TENANT_ID);
  if(!Number.isSafeInteger(tenant)||tenant<1||process.env.MIS_PARKING_GENERATION_MODE!=='on'||process.env.MIS_POSTING_MODE!=='on')return;
  const requests=await this.repo.query(`SELECT r.id::text,r.house_id,r.bills,r.command->>'amountCents' amount FROM mis_parking_requests r
    JOIN mis_parking_bindings b ON b.tenant_id=r.tenant_id AND b.house_id=r.house_id AND b.registration_id=r.registration_id AND b.plate=r.plate
    WHERE r.tenant_id=$1 AND r.state='ready' AND r.posting_id IS NULL AND r.id>$2 AND EXISTS (
      SELECT 1 FROM business_transactions t JOIN parking_operations o ON o.tenant_id=t.tenant_id AND o.database=r.command->>'database'
        AND o.kind='renew_vehicle' AND o.status='completed' AND o.payload->>'businessTxnNo'=t.txn_no AND o.result->>'verified'='true'
        AND o.result->>'plate'=r.plate AND o.result->>'endDate'=t.end_date::text
      WHERE t.tenant_id=r.tenant_id AND t.house_id=r.house_id AND t.community_id=r.community_id AND t.service_type='parking_monthly'
        AND t.status='paid' AND t.external_sync_status='synced' AND t.snapshot#>>'{parking,plate}'=r.plate
        AND NOT (t.snapshot ? 'reversedByTxnNo' OR t.snapshot ? 'parkingMis'))
    ORDER BY r.id LIMIT 5`,[tenant,this.legacyCursor]);
  this.legacyCursor=requests.length===5?requests[4].id:'0';
  for(const request of requests){
   try{
    const ids=request.bills.filter((b:{action:string})=>b.action==='reuse').map((b:{billId:string})=>b.billId);
    const r=await findSettlement(this.repo.manager,tenant,request.house_id,ids);
    if(!r||r.id!==request.id||r.posting_id||r.snapshot.parkingMis)continue;
    checkSettlement(r,ids,Number(request.amount));
    const mapping=resolveMisCollector(process.env.MIS_POSTING_MAPPING,tenant,r.cashier,r.method);
    const command:MisPostingCommand={...mapping,ownerId:r.command.ownerId!,officeCodes:[r.command.office],paidDate:r.collected,
      receiptNo:'PMS:'+r.original.toString(36).toUpperCase(),
      bills:r.bills.filter(b=>b.action==='reuse').map(b=>({id:b.billId,period:b.period,feeCode:r.fee_code,amountCents:b.collectCents}))};
    const checks=compareParkingBills(command,await this.connector.readParkingBills(command));
    const missing=[...new Set(checks.flatMap(b=>b.differences))];
    if(!checks.length||checks.some(b=>!b.paidAt||b.refunded)||missing.some(d=>!['缺少收款方式编号','缺少收款人编号','缺少凭证号'].includes(d)))continue;
    await this.repo.manager.transaction(async m=>{
     const current=await findSettlement(m,tenant,request.house_id,ids,true);
     if(!current||JSON.stringify(current)!==JSON.stringify(r))return;
     const [binding]=await m.query('SELECT plate FROM mis_parking_bindings WHERE tenant_id=$1 AND house_id=$2 AND registration_id=$3 FOR UPDATE',[tenant,r.house_id,r.registration_id]);
     if(binding?.plate!==r.plate)return;
     const audit={original:r.original,checkedAt:new Date().toISOString(),missing,bills:checks,reason:'一通原账已缴，保留原收款，未重复销账或续期'};
     await m.query(`UPDATE mis_parking_requests SET posting_id=$3,state='synced',updated_at=clock_timestamp(),last_error=NULL,
       command=command||$4::jsonb WHERE tenant_id=$1 AND id=$2 AND state='ready' AND posting_id IS NULL`,
       [tenant,r.id,r.original,JSON.stringify({legacyReconciliation:audit})]);
    });
   }catch(error){
    if(!(error instanceof ConflictException))new Logger(MisPostingService.name).warn('停车原单只读核对未完成，已保留申请 #'+request.id);
   }
  }
 }

 async inspectParking(id:number,user:AuthUser,access:ResolvedAccess){
  const scope=this.scope(user,access);
  const row=await this.repo.findOne({where:{id,tenantId:user.tenantId!}});
  if(!row||row.serviceType!=='parking_monthly'||!row.houseId||scope&&!scope.includes(row.communityId!))
    throw new ForbiddenException('原单不在当前管理范围');
  const saved=row.snapshot.parkingMis as {requestId:string;command:MisPostingCommand;status:string}|undefined;
  if(!saved)throw new ConflictException('未找到已确认的原凭证');
  if(saved.status==='synced')return {synced:true,original:id,receiptNo:saved.command.receiptNo};
  return this.settleParking({original:id,requestId:saved.requestId,confirmed:true,houseId:row.houseId,
    amountCents:row.amountCents,billIds:saved.command.bills.map(b=>b.id)},user,access,true);
 }

 async settleParking(dto:import('./mis-posting.dto').SettleParkingDto,user:AuthUser,access:ResolvedAccess,inspectOnly=false){
  const tenant=user.tenantId!;
  if(process.env.MIS_POSTING_MODE!=='on'||process.env.MIS_PARKING_GENERATION_MODE!=='on'||dto.confirmed!==true)
    throw new ConflictException('未确认补销账或写入未启用');
  const row=await this.parkingMatch(dto,user,access);
  if(!row||row.original!==dto.original||row.id!==dto.requestId)
    throw new ConflictException('关联已变化或已办结，请刷新原单，不要再次收款');
  let command:MisPostingCommand=row.snapshot.parkingMis?.command;
  if(!command&&inspectOnly)throw new ConflictException('未找到原凭证，请勿重复收款');
  if(!command){
    const context=await this.reader.postingContext(dto.houseId,dto.billIds,user,access);
    if(context.communityId!==row.community_id||context.houseId!==row.house_id||context.ownerId!==row.command.ownerId||!context.officeCodes.includes(row.command.office))
      throw new ConflictException('原单房屋不一致');
    let mapping;
    try{mapping=resolveMisCollector(process.env.MIS_POSTING_MAPPING,tenant,row.cashier,row.method)}
    catch{throw new ConflictException('须先核对原收款员与原收款方式的一通 MIS 映射')}
    command={...mapping,ownerId:context.ownerId,officeCodes:context.officeCodes,bills:context.bills,
      paidDate:row.collected,receiptNo:'PMS:'+row.original.toString(36).toUpperCase()};
  }
  if(validateMisPosting(command)!==dto.amountCents||command.bills.length!==dto.billIds.length||
    !command.bills.every(b=>b.feeCode===row.fee_code&&row.bills.some(x=>x.billId===b.id&&x.period===b.period&&x.collectCents===b.amountCents&&x.action==='reuse')))
    throw new ConflictException('原凭证逐月账单不一致，未补销账');
  // A committed reservation survives an ambiguous remote commit. It never enters the renewal queue.
  const locked=async(m:import('typeorm').EntityManager)=>{
    for(const id of [...dto.billIds].sort())await m.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['mis:'+tenant+':'+id]);
    const current=await findSettlement(m,tenant,dto.houseId,dto.billIds,true);
    if(!current||current.original!==row.original||current.id!==row.id||current.plate!==row.plate||current.community_id!==row.community_id||
      current.method!==row.method||current.cashier!==row.cashier||current.collected!==row.collected)
      throw new ConflictException('原单状态变化，请刷新核对，不要重复收款');
    checkSettlement(current,dto.billIds,dto.amountCents);
    await this.checkOverlap(m.getRepository(BusinessTransaction),user,dto.billIds);
    if(String((await this.checkParking(m,dto,command,user,true,true))?.id)!==row.id)throw new ConflictException('车位申请发生变化');
    return current;
  };
  await this.repo.manager.transaction(async m=>{
    const current=await locked(m);
    if(current.snapshot.parkingMis)return;
    const evidence={requestId:row.id,command,status:'pending',confirmedBy:user.id,confirmedAt:new Date().toISOString()};
    await m.query("UPDATE business_transactions SET snapshot=jsonb_set(snapshot,'{parkingMis}',$1::jsonb),updated_at=now() WHERE id=$2 AND tenant_id=$3",[JSON.stringify(evidence),row.original,tenant]);
    await m.query("UPDATE mis_parking_requests SET posting_id=$1,updated_at=now() WHERE id=$2 AND tenant_id=$3",[row.original,row.id,tenant]);
  });
  const outcome=await this.repo.manager.transaction(async m=>{
    const current=await locked(m);
    const saved=current.snapshot.parkingMis;
    if(!saved||Number(current.posting_id)!==row.original)throw new ConflictException('原凭证未保留，请核对');
    let result;
    try{
      result=inspectOnly?await this.connector.inspect(saved.command):await settleReceipt(this.connector,saved.command);
      if(result?.state!=='synced')throw new ConflictException('凭证尚未核实');
    }
    catch(e){throw new ConflictException((e instanceof MisPostingError&&e.state==='refused'?e.message+'。':'')+'未确认一通 MIS 销账。已保留停车收款，请从原单核对，勿重复收款或续期。')}
    const evidence={...saved,result,status:'synced',verifiedAt:new Date().toISOString(),verifiedBy:user.id};
    await m.query("UPDATE business_transactions SET snapshot=jsonb_set(snapshot,'{parkingMis}',$1::jsonb),updated_at=now() WHERE id=$2 AND tenant_id=$3",[JSON.stringify(evidence),row.original,tenant]);
    await m.query("UPDATE mis_parking_requests SET state='synced',last_error=NULL,updated_at=now() WHERE id=$1 AND tenant_id=$2",[row.id,tenant]);
    return {synced:true,original:row.original,receiptNo:saved.command.receiptNo};
  });
  await this.refreshMirror(tenant,command);
  return outcome;
 }
 async preflight(dto:Omit<CreateMisPosting,'confirmed'|'idempotencyKey'>,user:AuthUser,access?:ResolvedAccess){
  this.scope(user,access);
  if(process.env.MIS_POSTING_MODE!=='on')throw new ServiceUnavailableException('MIS正式收款尚未启用，请勿在PMS收款');
  if(process.env.MIS_PARKING_GENERATION_MODE==='on'){
    const r=await this.parkingMatch(dto,user,access);
    if(r&&!r.snapshot.parkingMis){
      const audit=await this.readParkingBills(r.id,user,access!);
      if(audit.original!==r.original||audit.bills.some(b=>b.refunded||b.paidAt))
        throw new ConflictException('停车已收款，一通 MIS 有已缴或退款记录。请刷新账单并核对原单，不要再次收款、销账或续期');
    }
    if(r)return {ok:true,collectorName:'原收款人',collectorPrefilled:false,collectorChanged:false,
      parking:{original:r.original,requestId:r.id,txnNo:r.txn_no,plate:r.plate,method:r.method,paidDate:r.collected,
        periods:r.bills.filter(b=>b.action==='reuse').map(b=>b.period),pending:!!r.snapshot.parkingMis}};
  }
  const {context,command,collectorPrefilled,collectorChanged}=await this.prepare(dto,user,access,'PMS:CHECK-ONLY');
  await this.checkOverlap(this.repo,user,dto.billIds);
  const plan=await this.renewalPlan(this.repo.manager,dto,context,command,user,false,await this.registration(context,user,access));
  return {ok:true,renewal:plan?.view,...(!plan&&['04','14'].includes(command.bills[0].feeCode)?{parkingNotice:'未匹配唯一可续期车牌。本次只收款并销账，如需续期请按车位分别选账并核对绑定。'}:{}),collectorName:command.collectorName,collectorPrefilled,collectorChanged};
 }
 async create(dto:CreateMisPosting,user:AuthUser,access?:ResolvedAccess):Promise<BusinessTransaction>{
  const scope=this.scope(user,access);
  if(process.env.MIS_POSTING_MODE!=='on')throw new ServiceUnavailableException('MIS正式收款尚未启用，请勿在PMS收款；源库未修改');
  if(Object.keys(dto).some(k=>!['houseId','billIds','amountCents','paymentMethod','confirmed','idempotencyKey','renewalKey','renewalEndDate','hmpayId'].includes(k)))throw new BadRequestException('收款人和MIS内部字段只能由服务端确定');
  if(dto.confirmed!==true||!Number.isSafeInteger(dto.houseId)||dto.houseId<1||!/^[-a-f0-9]{36}$/i.test(dto.idempotencyKey)||!/^\w{8}-\w{4}-\w{4}-\w{4}-\w{12}$/i.test(dto.idempotencyKey)||!Number.isSafeInteger(dto.amountCents)||dto.amountCents<0)throw new BadRequestException('请核对住户、金额并确认收款');
  if(!Array.isArray(dto.billIds)||!dto.billIds.length||dto.billIds.length>120||dto.billIds.some(id=>typeof id!=='string'||!/^[1-9]\d{0,17}$/.test(id))||new Set(dto.billIds).size!==dto.billIds.length)throw new BadRequestException('请选择1至120条不重复的MIS账单');
  if(dto.renewalEndDate!==undefined){
    const d=dto.renewalEndDate;
    if(!dto.renewalKey||typeof d!=='string'||!/^20\d{2}-\d{2}-\d{2}$/.test(d)||!Number.isFinite(Date.parse(d))||new Date(d).toISOString().slice(0,10)!==d)
      throw new BadRequestException('车牌续期日期无效，未登记收款');
  }
  const fingerprint=createHash('sha256').update(JSON.stringify([user.id,dto.houseId,[...dto.billIds].sort(),dto.amountCents,dto.paymentMethod,...(dto.renewalKey?[dto.renewalKey,dto.renewalEndDate]:[])])).digest('hex');
  const txnNo='MIS-'+dto.idempotencyKey.toLowerCase();
  const match=(row:BusinessTransaction)=>{if(row.createdBy!==user.id||(row.snapshot.mis as any)?.fingerprint!==fingerprint)throw new ConflictException('同一幂等标识已用于不同收款，请在原办理记录核对');if(scope&&(!row.communityId||!scope.includes(row.communityId)))throw new ForbiddenException('原收款单不在当前数据范围');return row;};
  const previous=await this.repo.findOne({where:{tenantId:user.tenantId!,txnNo}});if(previous)return match(previous);
  const [reserved]=await this.repo.query("SELECT nextval(pg_get_serial_sequence('business_transactions','id')) AS id");
  const receiptSequence=Number(reserved.id);
  if(!Number.isSafeInteger(receiptSequence)||receiptSequence<1)throw new Error('无法分配办理单号');
  const {context,command,amount}=await this.prepare(dto,user,access,'PMS:'+receiptSequence.toString(36).toUpperCase());
  const registration=await this.registration(context,user,access);
  const row=this.repo.create({tenantId:user.tenantId!,txnNo,serviceType:(context.bills[0].feeCode==='01'?'mis_property':'mis_berth') as BusinessServiceType,status:BusinessTransactionStatus.PAID,ruleId:null,communityId:context.communityId,houseId:context.houseId,ownerId:null,targetType:'mis_owner',targetId:null,quantity:context.bills.length,startDate:null,endDate:null,amountCents:amount,paymentMethod:dto.paymentMethod,externalSyncStatus:'mis_queued',invoiceStatus:'not_required',remark:null,snapshot:{house:{id:context.houseId,address:context.address,...(context.ownerName&&{ownerName:context.ownerName})},mis:{fingerprint,command,attempts:0}},createdBy:user.id,updatedBy:user.id});
  try{return await this.repo.manager.transaction(async manager=>{
   // Sorted, transaction-scoped database locks serialize competing receipts across API processes.
   for(const id of [...dto.billIds].sort())await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`mis:${user.tenantId}:${id}`]);
   const durable=manager.getRepository(BusinessTransaction);
   const concurrent=await durable.findOne({where:{tenantId:user.tenantId!,txnNo}});if(concurrent)return match(concurrent);
   await this.checkOverlap(durable,user,dto.billIds);
   const plan=await this.renewalPlan(manager,dto,context,command,user,true,registration);
   if(dto.renewalKey!==undefined&&dto.renewalKey!==plan?.view.key)
     throw new ConflictException('续期车牌或账期发生变化，请刷新核对，未登记收款');
   if(!dto.renewalKey&&plan&&!plan.ready)throw new ConflictException('请刷新并核对续期车牌，未登记收款');
   const renewal=plan&&{plate:plan.plate,billEndDate:plan.view.endDate,endDate:dto.renewalEndDate??plan.view.endDate,
     custom:!!dto.renewalEndDate,operator:user.id,recordedAt:new Date().toISOString()};
   if(renewal)row.snapshot.renewal=renewal;
   const saved=await durable.save(row);
   if(dto.hmpayId)await bindHmpay(manager,user,dto.hmpayId,saved.id,saved.amountCents,dto.paymentMethod,JSON.stringify(['mis',dto.houseId,[...dto.billIds].sort()]));
   if(plan?.ready&&!plan.ready.remaining.length){
     await manager.query("UPDATE mis_parking_requests SET posting_id=$1,state='paid',updated_at=now(),command=command || $3::jsonb WHERE id=$2",
       [saved.id,plan.ready.id,JSON.stringify({renewal})]);
   }else if(plan){
     if(plan.ready){
       // 原申请保留未缴明细和生成时的快照。本次收款另关联唯一的续期任务。
       const r=plan.ready,remaining=r.remaining;
       const amountCents=remaining.reduce((sum:number,b:{collectCents:number})=>sum+b.collectCents,0);
       const original=r.command.generatedSnapshot??{bills:r.bills,amountCents:r.command.amountCents};
       await manager.query(`UPDATE mis_parking_requests SET bills=$1,command=command || $2::jsonb,updated_at=now() WHERE id=$3`,
         [JSON.stringify(remaining),JSON.stringify({amountCents,generatedSnapshot:original}),r.id]);
     }
     const bills=command.bills.map(b=>({action:'reuse',period:b.period,billId:b.id,collectCents:b.amountCents}));
     const detail={renewal,database:plan.database,decision:{kind:'ordinary',firstCar:false},amountCents:amount,sourceRequest:plan.ready?.id,spaceNo:plan.ready?.command.spaceNo??registration?.spaceNo,garageCode:plan.ready?.command.garageCode??registration?.garageCode};
     await manager.query(`INSERT INTO mis_parking_requests(tenant_id,house_id,community_id,registration_id,fee_code,plate,first_month,last_month,
       request_key,created_by,state,command,bills,posting_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'paid',$11,$12,$13)`,
       [user.tenantId,dto.houseId,context.communityId,plan.registrationId,command.bills[0].feeCode,plan.plate,plan.first,plan.last,
        randomUUID(),user.id,JSON.stringify(detail),JSON.stringify(bills),saved.id]);
   }
   return saved;
  });}catch(e){if((e as any)?.code!=='23505')throw e;const race=await this.repo.findOne({where:{tenantId:user.tenantId!,txnNo}});if(!race)throw new ConflictException('原收款正在保存，请按原单核对，勿重新收款');return match(race);}
 }
}
