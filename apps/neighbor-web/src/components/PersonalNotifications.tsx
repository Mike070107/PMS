import { useEffect,useRef,useState } from 'react';
import { request } from '@pms/api-client';
import { useNavigate } from 'react-router-dom';

interface Message {id:number;title:string;readAt:string|null;eventKey:string;payload:{parkingRequestId?:string}}
export default function PersonalNotifications({close,onRead}:{close:()=>void;onRead:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null),navigate=useNavigate();
  const [messages,setMessages]=useState<Message[]|null>(null),[error,setError]=useState('');
  useEffect(()=>{
    dialog.current?.showModal();let active=true;
    request<Message[]>({url:'/notifications'}).then(data=>{if(active)setMessages(data)}).catch(e=>{if(active)setError(e.message)});
    return ()=>{active=false;};
  },[]);
  async function open(m:Message){
    try{
      if(!m.readAt){await request({method:'POST',url:'/notifications/'+m.id+'/read'});
        setMessages(all=>all?.map(row=>row.id===m.id?{...row,readAt:new Date().toISOString()}:row)||[]);onRead();}
      const id=m.payload?.parkingRequestId;
      if(id&&/^\d+$/.test(id)){close();navigate((m.eventKey==='parking.review'?'/pending':m.eventKey==='parking.ready'?'/cashier':'/records')+'?parkingRequest='+id);}
    }catch(e){setError(e instanceof Error?e.message:'读取消息失败');}
  }
  return <dialog ref={dialog} onCancel={close} aria-label="我的通知" style={{width:'min(460px,92vw)',maxHeight:'75vh',padding:18,border:'1px solid var(--line)',borderRadius:12}}>
    <header style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}><b>我的通知</b><button className="btn sm" onClick={close}>关闭</button></header>
    {error&&<p role="alert">{error}</p>}{!error&&messages===null&&<p>读取中…</p>}{messages?.length===0&&<p>暂无消息</p>}
    {messages?.map(m=><button key={m.id} className="btn" style={{display:'block',width:'100%',height:'auto',textAlign:'left',whiteSpace:'normal',marginTop:8}} onClick={()=>void open(m)}>
      {m.readAt?'':'未读 · '}{m.title}</button>)}
  </dialog>
}
