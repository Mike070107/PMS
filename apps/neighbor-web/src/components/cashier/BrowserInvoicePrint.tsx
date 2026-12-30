import {useEffect,useRef,useState} from 'react';

// 仅加载已经核对过的原票。浏览器打印没有 Windows 作业号，不回填本机服务回执。
export default function BrowserInvoicePrint({url,disabled}:{url:string;disabled:boolean}){
 const frame=useRef<HTMLIFrameElement>(null);
 const [loaded,setLoaded]=useState('');
 const [manual,setManual]=useState(false);
 useEffect(()=>{setManual(false)},[url]);
 function print(){
   if(disabled)return;
   setManual(true);
   try{
     if(loaded===url&&frame.current?.contentWindow){frame.current.contentWindow.print();return}
   }catch{/* 内置 PDF 查看器可能禁止脚本调用打印 */}
   window.open(url,'_blank','noopener,noreferrer');
 }
 return <><iframe key={url} title="原票打印文档" aria-hidden="true" tabIndex={-1}
   style={{position:'fixed',width:1,height:1,opacity:0,pointerEvents:'none',border:0}} src={url} ref={frame} onLoad={()=>setLoaded(url)}/>
   <button type="button" className="btn" disabled={disabled} onClick={print}>浏览器打印</button>
   {manual&&<small role="status">请在浏览器中确认打印。如未弹出，请打开原票 PDF 按 Ctrl+P。请勿重复送印。</small>}</>;
}
