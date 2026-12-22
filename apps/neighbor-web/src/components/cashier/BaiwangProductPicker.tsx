import {useEffect,useId,useRef,useState} from 'react';
import {request} from '@pms/api-client';
import './baiwang-product-picker.css';

export type ListedProduct={id:string;spmc:string;spmcJc:string;spbm:string;rateBps:number};
interface Props {url:string;label:string;current?:string;disabled?:boolean;invalid?:boolean;error?:string;onSelect:(row:ListedProduct)=>void}
export default function BaiwangProductPicker({url,label,current,disabled,error:fieldError,invalid=!!fieldError,onSelect}:Props){
  const [open,show]=useState(false),[term,search]=useState(''),[rows,setRows]=useState<ListedProduct[]>([]);
  const [loading,setLoading]=useState(false),[error,setError]=useState(''),[retry,setRetry]=useState(0);
  const id=useId(),button=useRef<HTMLButtonElement>(null);
  function close(){show(false);button.current?.focus()}
  useEffect(()=>{
    if(!open)return;
    let live=true;
    const timer=setTimeout(()=>{
      request<ListedProduct[]>({url,query:{term},timeout:20000})
        .then(items=>{if(live)setRows(items)})
        .catch(e=>{if(live)setError(e instanceof Error?e.message:'无法读取百旺商品')})
        .finally(()=>{if(live)setLoading(false)});
    },150);
    return ()=>{live=false;clearTimeout(timer)};
  },[open,term,retry,url]);
  function reset(){setLoading(true);setRows([]);setError('')}
  return <div className="bw-picker" onKeyDown={e=>{if(open&&e.key==='Escape'){e.preventDefault();e.stopPropagation();close()}}}>
    <button ref={button} type="button" className="bw-picker-trigger" aria-label={label} aria-expanded={open}
      aria-controls={open?id:undefined} aria-invalid={invalid||undefined} aria-describedby={invalid?id+'-error':undefined}
      disabled={disabled} onClick={()=>{if(open)close();else{reset();search('');show(true)}}}>{current||'从百旺选择商品'} <span aria-hidden="true">▾</span></button>
    {invalid&&<small id={id+'-error'}>{fieldError||'请选择百旺商品'}</small>}
    {open&&<div id={id} className="bw-picker-panel">
      <input autoFocus aria-label="搜索百旺商品" placeholder="搜索百旺商品名称" maxLength={100} value={term} onChange={e=>{reset();search(e.target.value)}}/>
      {loading?<p role="status">正在读取百旺商品…</p>:error?<p role="alert">{error} <button type="button" onClick={()=>{reset();setRetry(r=>r+1)}}>重试</button></p>:
        !rows.length?<p role="status">没有符合条件的普通应税商品，可换个名称搜索。</p>:
        <ul aria-label="百旺商品结果">{rows.map(row=><li key={row.id}><button type="button" onClick={()=>{onSelect(row);close()}}>
          <strong>{row.spmcJc}</strong><small>{row.spbm} · 税率 {row.rateBps/100}%</small></button></li>)}</ul>}
      <button type="button" className="btn" onClick={close}>收起</button>
    </div>}
  </div>;
}
