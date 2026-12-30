import { useId, useState } from 'react';
import { createPortal } from 'react-dom';
import Icon from './Icon';
import './cell-detail.css';

// 仅在用户展开时创建详情，避免长列表为每条备注挂载一个弹窗。
export default function CellDetail({ text, title, compact = false }: {
  text: string; title: string; compact?: boolean;
}) {
  if (!text || (!compact && text.length <= 16 && !/[\r\n]/.test(text))) return <>{text}</>;
  return <DetailButton text={text} title={title} compact={compact}/>;
}

function DetailButton({ text, title, compact }: { text: string; title: string; compact: boolean }) {
  const id = useId();
  const [open,setOpen] = useState(false);
  return <>
    <button type="button" className={'cell-detail-toggle'+(compact?' is-compact':'')}
      aria-haspopup="dialog" aria-label={'查看'+title}
      onKeyDown={event=>event.stopPropagation()}
      onClick={event=>{event.stopPropagation();setOpen(true)}}>
      {!compact && <span className="cell-detail-summary">{text}</span>}
      <span className="cell-detail-link"><Icon name={compact?'alert':'file'} size={14}/>{compact?'查看异常':'查看全文'}</span>
    </button>
    {open && createPortal(
      <dialog ref={el=>{if(el&&!el.open)el.showModal()}} className="cell-detail"
        aria-labelledby={id} onClick={event=>event.stopPropagation()}
        onKeyDown={event=>event.stopPropagation()} onClose={()=>setOpen(false)}>
        <header><h2 id={id}>{title}</h2><button type="button" className="btn" aria-label="关闭详情"
          onClick={event=>event.currentTarget.closest('dialog')?.close()}><Icon name="x" size={18}/></button></header>
        <div className="cell-detail-text" tabIndex={0}>{text}</div>
      </dialog>, document.body)}
  </>;
}
