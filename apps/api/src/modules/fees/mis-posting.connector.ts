import { generateParkingMonths, ParkingGeneration } from './mis-parking-generation';
import {Injectable,OnModuleDestroy} from '@nestjs/common';
import {buildMisPostingSql,MisPostingCommand,MisPostingError,createMssqlPostingDriver,executeMisPosting,inspectMisPosting} from './mis-posting.util';
/** Separate lazy write boundary; importing/starting the application never connects or writes. */
@Injectable()
export class MisPostingConnector implements OnModuleDestroy{
 private poolPromise:Promise<any>|null=null;
 private async pool(){
  if(!process.env.MIS_FEES_USER||!process.env.MIS_FEES_PASSWORD||!process.env.MIS_FEES_TENANT_ID)throw new MisPostingError('MIS服务端连接未配置','refused');
  if(!this.poolPromise){const sql=require('mssql');const e=process.env;const pool=new sql.ConnectionPool({server:e.MIS_FEES_SERVER||'wjwy.mis.shxwit.com',port:Number(e.MIS_FEES_PORT||1533),database:e.MIS_FEES_DATABASE||'MIS吴泾物业',user:e.MIS_FEES_USER,password:e.MIS_FEES_PASSWORD,connectionTimeout:8000,requestTimeout:15000,pool:{min:0,max:2,idleTimeoutMillis:30000,acquireTimeoutMillis:8000},options:{encrypt:true,trustServerCertificate:e.MIS_FEES_TRUST_CERTIFICATE==='true',tdsVersion:'7_3_B',appName:'PMS-MIS-Posting',...(e.MIS_FEES_LEGACY_TLS==='true'?{cryptoCredentialsDetails:{minVersion:'TLSv1',ciphers:'DEFAULT@SECLEVEL=0'}}:{})}});pool.on('error',()=>{this.poolPromise=null;void pool.close().catch(()=>{})});this.poolPromise=pool.connect().catch(async()=>{this.poolPromise=null;await pool.close().catch(()=>{});throw new MisPostingError('MIS连接未完成，请核查原单后重试','not_posted')});}
  return this.poolPromise;
 }
 private async driver(){return createMssqlPostingDriver(await this.pool());}
 async generateParking(command:ParkingGeneration){
  if(process.env.MIS_POSTING_MODE!=='on'||process.env.MIS_PARKING_GENERATION_MODE!=='on')throw new MisPostingError('停车应收写入尚未开启','refused');
  const sql=require('mssql');
  const transaction=new sql.Transaction(await this.pool());
  await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    const result=await generateParkingMonths(command,async(text,params)=>{
      const req=transaction.request();
      for(const [key,value] of Object.entries(params))req.input(key,sql.NVarChar(128),value);
      return (await req.query(text)).recordset??[];
    });
    await transaction.commit();
    return result;
  } catch(error){await transaction.rollback().catch(()=>undefined);throw error;}
 }
 async post(command:MisPostingCommand){if(process.env.MIS_POSTING_MODE!=='on')throw new MisPostingError('MIS正式写入未启用，未修改源库','refused');return executeMisPosting(command,await this.driver(),true);}
 async readParkingBills(command:MisPostingCommand){
  const query=buildMisPostingSql(command);
  const tx=await (await this.driver()).begin('SERIALIZABLE');
  try{return (await tx.query(query.select,query.params)).recordset??[]}
  finally{await tx.rollback()}
 }
 async inspect(command:MisPostingCommand){return inspectMisPosting(command,await this.driver());}
 async onModuleDestroy(){const p=this.poolPromise;this.poolPromise=null;if(p)await p.then(pool=>pool.close()).catch(()=>{});}
}
