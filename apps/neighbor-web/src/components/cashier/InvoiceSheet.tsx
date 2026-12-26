import {useEffect, useRef, useState} from 'react';
import type {PDFDocumentProxy, PDFDocumentLoadingTask} from 'pdfjs-dist';

type Props = {blob:Blob; onReady:(value:Blob|null)=>void; retry:()=>void};

export default function InvoiceSheet({blob,onReady,retry}:Props){
  const [doc,setDoc]=useState<PDFDocumentProxy>();
  const [page,setPage]=useState(1),[zoom,setZoom]=useState(false);
  const [ready,setReady]=useState(false),[failed,setFailed]=useState(false);
  const canvas=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    let disposed=false, task:PDFDocumentLoadingTask|undefined;
    async function load(){
      const pdf=await import('pdfjs-dist');
      pdf.GlobalWorkerOptions.workerSrc=new URL('pdfjs-dist/build/pdf.worker.min.mjs',import.meta.url).href;
      const data=await blob.arrayBuffer();
      if(disposed)return;
      task=pdf.getDocument({data,isEvalSupported:false,stopAtErrors:true});
      const file=await task.promise;
      if(file.numPages<1||file.numPages>50)throw Error('原票页数异常');
      if(!disposed)setDoc(file);
    }
    void load().catch(()=>{if(!disposed)setFailed(true)});
    return ()=>{disposed=true;void task?.destroy()};
  },[blob]);

  useEffect(()=>{
    if(!doc)return;
    let disposed=false;
    async function render(file:PDFDocumentProxy){
      const source=await file.getPage(page);
      if(disposed)return;
      // Match tools/baiwang-workbench/printer.py a4_sheet, in millimetres.
      const mm=6, base=source.getViewport({scale:1});
      const scale=mm*Math.min(196/base.width,139.5/base.height);
      const viewport=source.getViewport({scale});
      const layer=document.createElement('canvas');
      layer.width=Math.ceil(viewport.width);
      layer.height=Math.ceil(viewport.height);
      await source.render({canvas:layer,viewport}).promise;
      if(disposed)return;
      const sheet=canvas.current!;
      const ctx=sheet.getContext('2d')!;
      ctx.fillStyle='#fff';
      ctx.fillRect(0,0,sheet.width,sheet.height);
      ctx.filter='grayscale(1)';
      ctx.drawImage(layer,(210*mm-viewport.width)/2,(149.5*mm-viewport.height)/2);
      source.cleanup();
      setReady(true);
      onReady(blob);
    }
    void render(doc).catch(()=>{if(!disposed)setFailed(true)});
    return ()=>{disposed=true};
  },[doc,page,blob,onReady]);

  function turn(next:number){
    setReady(false);onReady(null);setPage(next);setZoom(false);
  }
  if(failed)return <p role="alert">无法生成打印预览，尚未送印。请核对原票 PDF。 <button className="btn" onClick={retry}>重新加载预览</button></p>;
  return <>
    <div className="invoice-sheet-tools">
      <span>A4 竖向 · 上半页 A5 横向 · 黑白</span>
      {doc&&doc.numPages>1&&<span>
        <button className="btn sm" disabled={!ready||page===1} onClick={()=>turn(page-1)}>上一页</button>
        {page} / {doc.numPages}（打印全部）
        <button className="btn sm" disabled={!ready||page===doc.numPages} onClick={()=>turn(page+1)}>下一页</button>
      </span>}
      <button className="btn sm" disabled={!ready} onClick={()=>setZoom(!zoom)}>{zoom?'整页预览':'放大预览'}</button>
    </div>
    <div className={'invoice-sheet'+(zoom?' zoom':'')} key={page}>
      {!ready&&<p role="status">正在生成打印预览…</p>}
      <canvas ref={canvas} hidden={!ready} aria-label="A4 打印预览" width={210*6} height={297*6}/>
    </div>
  </>;
}
