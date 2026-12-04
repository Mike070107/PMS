import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import QRCode from 'antd/es/qr-code';
import { request } from '@pms/api-client';
import { apiBaseURL } from '@/lib/api-base';
import './invoice-pickup.css';

interface Pickup { number: string; buyer: string; amountCents: number; token: string; expiresAt: number }
interface Props { id: number; number: string }

export default function InvoicePickup(props: Props) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <><button ref={trigger} type="button" className="btn" onClick={event => {event.stopPropagation(); setOpen(true)}}>展示下载二维码</button>
    {open && createPortal(<PickupDialog {...props} close={() => {setOpen(false); trigger.current?.focus({preventScroll:true})}}/>, document.body)}</>;
}

function PickupDialog({id, number, close}: Props & {close: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null), code = useRef<HTMLDivElement>(null);
  const [offer, setOffer] = useState<Pickup>(), [error, setError] = useState(''), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  useEffect(() => {
    let current = true;
    setOffer(undefined); setError('');
    request<Pickup>({method:'POST', url:'/fees/baiwang/cashier/'+id+'/pickup', timeout:45000}).then(data => {
      if (data.number !== number || !data.token || !(data.expiresAt > Date.now())) throw Error('领取信息与本张发票不符，请重新读取');
      if (current) setOffer(data);
    }).catch(err => {if (current) setError(err instanceof Error ? err.message : '暂时无法领取原票')});
    return () => { current = false };
  }, [id, number, attempt]);
  useEffect(() => {
    if (!offer) return;
    const timer = setTimeout(() => {setOffer(undefined); setError('二维码已到期，请重新展码')}, Math.max(0, offer.expiresAt-Date.now()));
    return () => clearTimeout(timer);
  }, [offer]);

  function dismiss() {
    dialog.current?.close();
    close();
  }
  function save() {
    const src = code.current?.querySelector('canvas');
    if (!src) return;
    const image = document.createElement('canvas'), margin = Math.ceil(src.width / 8);
    image.width = image.height = src.width + 2 * margin;
    const context = image.getContext('2d');
    if (!context) return;
    context.fillStyle = '#fff'; context.fillRect(0,0,image.width,image.height); context.drawImage(src,margin,margin);
    const link = document.createElement('a');
    link.download = number + '-领取码.png'; link.href = image.toDataURL('image/png'); link.click();
  }
  const link = new URL(apiBaseURL.replace(/\/$/,'')+'/fees/baiwang/pickup', window.location.origin);
  if (offer) link.hash = offer.token;
  return <dialog ref={dialog} className="invoice-pickup" aria-label="发票下载二维码"
    onCancel={event => {event.preventDefault(); event.stopPropagation(); dismiss()}}
    onClick={event => event.stopPropagation()}>
    <div className="ip-head"><strong>发票下载二维码</strong><button type="button" aria-label="关闭二维码" onClick={dismiss}>×</button></div>
    <div className="ip-body">
      <h2>请扫描二维码</h2>
      {offer ? <>
        <div className="ip-code" ref={code}><QRCode type="canvas" value={link.href} size={512} bordered={false} color="#000" bgColor="#fff" errorLevel="M"/></div>
        <p className="ip-help">打开微信扫一扫，下载电子发票原件</p>
        <dl><dt>发票号码</dt><dd>{offer.number}</dd><dt>购方名称</dt><dd>{offer.buyer}</dd>
          <dt>价税合计</dt><dd className="ip-amount">¥ {(offer.amountCents / 100).toFixed(2)}</dd></dl>
        <p className="ip-until">领取码有效至 {new Date(offer.expiresAt).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})}</p>
        <button className="ip-action" type="button" onClick={save}>保存二维码</button>
      </> : error ? <><p role="alert">{error}</p><button type="button" className="ip-action" onClick={() => setAttempt(n => n+1)}>重新展码</button></> :
        <p role="status">正在核对发票原件…</p>}
    </div>
  </dialog>;
}
