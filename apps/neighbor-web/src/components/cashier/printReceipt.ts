import {auth} from '@/lib/auth';
import {request} from '@pms/api-client';

export function printAttempt(id:number,number:string,kind:'print'|'reprint',attempt=crypto.randomUUID().replace(/-/g,'')){
 const identity=auth.captureIdentity();
 return async(state:'sending'|'sent'|'unknown',job?:number)=>{
  // 仅重传队列回执，绝不在此重发打印作业。
  for(let n=0;n<2;n++){
   if(!auth.isCurrent(identity))return false;
   try{
    const receipt=await request<{state:string;job?:number}>({method:'POST',url:'/fees/baiwang/cashier/'+id+'/print-receipt',
     data:{attempt,number,kind,state,job},timeout:6000});
    return receipt.state===state&&(state!=='sent'||receipt.job===job);
   }catch(e){if([400,401,403,404,409].includes((e as {httpStatus?:number}).httpStatus||0))break}
  }
  return false;
 };
}
