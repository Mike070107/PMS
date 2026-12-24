import type {PaymentProof} from './ReceiptProgress';
import {useEffect,useRef,useState} from 'react';import {request} from '@pms/api-client';import {useSession} from '@/lib/auth';import {can} from '@/lib/perm';import {money,payLabel} from '@/lib/format';
interface Posting extends PaymentProof{id:number;txnNo:string;status:string;amountCents:number;paymentMethod:string;receiptNo?:string;address?:string;externalSyncStatus:string;execution?:{finishedAt?:string;lastError?:string|null};}
const LABEL:Record<string,string>={mis_queued:'已收款，等待核销',mis_running:'正在写入 MIS',mis_checking:'正在核验原凭证',mis_unknown:'结果未知 · 只核对原凭证',mis_manual:'需人工核对原单',mis_failed:'MIS销账未完成',synced:'核销成功，已回读'};
export default function MisPostingStatus({id,onSynced,onProgress}:{id:number;onProgress?:(row:PaymentProof)=>void;onSynced?:(row:Posting)=>void}){
 const progress=useRef(onProgress);progress.current=onProgress;
 const synced=useRef(onSynced);
 synced.current=onSynced;
 const session=useSession(),key=JSON.stringify([id,session.generation,session.user?.id,session.actingTenant?.id,session.access?.scopeAll,session.access?.communityIds]),gen=useRef({key,n:0});if(gen.current.key!==key)gen.current={key,n:gen.current.n+1};
 const [data,setData]=useState<{key:string;row:Posting}|null>(null),[error,setError]=useState(''),[elapsed,setElapsed]=useState(0),[version,setVersion]=useState(0),[busy,setBusy]=useState(false),running=useRef(false);
 useEffect(()=>{let alive=true,stopped=false,timer:ReturnType<typeof setTimeout>|undefined,clockTimer:ReturnType<typeof setTimeout>|undefined;const n=++gen.current.n,started=Date.now(),valid=()=>alive&&gen.current.key===key&&gen.current.n===n;setError('');setElapsed(0);
  const clock=()=>{if(!valid()||stopped)return;setElapsed(Math.floor((Date.now()-started)/1000));clockTimer=setTimeout(clock,1000)};
  const tick=async()=>{try{const row=await request<Posting>({url:`/fees/mis/postings/${id}`,timeout:25000});if(!valid())return;if(row.id!==id)throw Error('wrong original receipt');setData({key,row});setError('');
    progress.current?.(row);
    const parkingPending=row.parking?.some(p=>p.state==='paid');
    if(row.status==='paid'&&row.externalSyncStatus==='synced'&&!parkingPending)synced.current?.(row);
    if((!parkingPending||row.externalSyncStatus!=='synced')&&['synced','mis_failed','mis_manual'].includes(row.externalSyncStatus)){stopped=true;clearTimeout(clockTimer);return}}catch{if(!valid())return;setError('原办理状态读取失败，收款事实不回退，请核对原单后重试')}
   if(!valid())return;if(Date.now()-started>=180000){stopped=true;clearTimeout(clockTimer);setError('3分钟内未取得完整回执，原办理单已保留；不要重复收款，可刷新核对原单')}else timer=setTimeout(()=>void tick(),3000);
  };void tick();clockTimer=setTimeout(clock,1000);return()=>{alive=false;gen.current.n++;clearTimeout(timer);clearTimeout(clockTimer)};
 },[key,version]);
 const row=data?.key===key?data.row:null;
 const retry=async()=>{if(running.current||!can('fees','edit')||!row||!['mis_unknown','mis_failed','mis_manual'].includes(row.externalSyncStatus))return;running.current=true;setBusy(true);const n=gen.current.n;try{const next=await request<Posting>({method:'POST',url:`/fees/mis/postings/${id}/retry`});if(gen.current.key===key&&gen.current.n===n){if(next.id!==id)throw Error('wrong original receipt');setData({key,row:next});setVersion(v=>v+1)}}catch(err){const e=err as {httpStatus?:number;message?:string};if(gen.current.key===key&&gen.current.n===n)setError(e?.httpStatus===409&&e.message?e.message:'原单核验或重试未完成，不要重新收款，请刷新核对')}finally{running.current=false;if(gen.current.key===key&&gen.current.n===n)setBusy(false)}};
 return <section aria-label="MIS办理执行状态" style={{overflowWrap:'anywhere'}}>{row?<><h3>{row.status==='paid'?'已登记收款':row.status==='refunded'?'已退款':'收款事实待核对'} · {money(row.amountCents/100)}</h3><p>{row.address||''} · {payLabel(row.paymentMethod)}</p><p>收据号 <span title={row.receiptNo||undefined} style={{display:'inline-block',maxWidth:'75%',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap',verticalAlign:'bottom'}}>{row.receiptNo||'待核对'}</span></p><div className={`tag ${row.externalSyncStatus==='synced'?'ok':'warn'}`}>{LABEL[row.externalSyncStatus]||'执行状态未确认'}</div>{row.execution?.lastError?<p>{row.execution.lastError}</p>:null}</>:<p>正在读取原办理单…</p>}
  {row&&!['synced','mis_failed','mis_manual'].includes(row.externalSyncStatus)?<p role="status">已等待 {elapsed} 秒 · {LABEL[row.externalSyncStatus]||'等待原单回执'}</p>:null}
  {error?<p role="alert">{error}</p>:null}<div style={{display:'flex',gap:8,flexWrap:'wrap',marginTop:12}}><button className="btn" onClick={()=>setVersion(v=>v+1)}>刷新原办理单</button>{row&&can('fees','edit')&&['mis_unknown','mis_failed','mis_manual'].includes(row.externalSyncStatus)?<button className="btn" disabled={busy} onClick={()=>void retry()}>先核原单，再重试销账</button>:null}</div><p className="muted">已登记的钱不会因外部异常回退；核验和重试只操作这张原单，不新建收款。</p>
 </section>;
}
