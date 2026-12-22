import {useId, useLayoutEffect, useRef} from 'react';
import type {AccessCardIssueBatch, AccessCardIssueItem} from '@pms/api-client/src/endpoints/access-card-issuance';
import {formatBeijingDateTime} from '@pms/shared-types';
import Icon from '@/components/Icon';
import {CardMark} from '@/components/access/IssuanceFields';
import './card-write-dialog.css';

type Props = {
  station: string;
  address: string;
  quantity: number;
  batch?: AccessCardIssueBatch | null;
  active?: AccessCardIssueItem;
  written?: boolean;
  registering?: boolean;
  busy?: boolean;
  failure?: string;
  onClose: () => void;
  onRetry?: () => void;
  onReview?: () => void;
  onRefresh?: () => void;
};

export function preflightLabel(card?:AccessCardIssueItem) {
  switch(card?.preflightStatus){
    case 'pending':return '正在查询捷顺登记';
    case 'allocating':return '捷顺查重通过，正在分配编号';
    case 'clear':return card.writeInProgress?'捷顺查重通过，正在验卡或写卡':'捷顺查重通过，等待发卡器写卡';
    case 'duplicate':return '捷顺已有登记，正在核对原卡';
    case 'error':return '捷顺查重失败，等待发卡器回执';
    default:return '';
  }
}

export function CardWriteDialog({station,address,quantity,batch,active,written,registering,busy,
  failure,onClose,onRetry,onReview,onRefresh}: Props) {
  const title=useId();
  const dialog=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const node=dialog.current!;
    node.showModal();
    return ()=>node.close();
  },[]);

  const cancelled=batch?.status==='cancelled';
  const review=active?.requiresCardCheck;
  const rejected=!review && active?.replacementAttempt!=null;
  const preflight=preflightLabel(active);
  const carried=batch?.events?.some(e=>e.step==='card_resume' && e.status==='started' && (!active || e.itemId===active.id));
  const prior=active?.lastErrorRef==='CARD_ORIGINAL';
  const receiptAt=active?.reviewAt;
  const uncertain=active?.requiresCardCheck || active?.lastErrorRef==='STD_CARD' || active?.cardStatus==='duplicate_card';
  const last=batch?.events?.slice().reverse().find(e=>e.itemId===active?.id);
  const retrying=busy || last?.step==='card_retry';
  const blocked=cancelled || rejected || uncertain || batch?.status==='needs_operator';
  const completed=batch?.items.filter(item=>item.cardStatus==='card_completed'||item.cardCompletedAt)??[];
  const current=active?.sequence??Math.min(completed.length+1,quantity);
  const alert=!written && (blocked && !active?.reviewPending || !!failure);
  const status=written?(carried?'原卡复核通过':'写卡成功'):cancelled?'任务已取消':registering?'正在登记本次发卡':
    failure?'正在核对原单':active?.reviewPending?(carried?'已识别原卡，正在续办':'正在只读核对原卡'):prior?'本次未重复写卡':active?.lastErrorRef==='CARD_HOLD'?'暂时无法续办':active?.lastErrorRef==='CARD_RISK'?'疑似非法复制卡':active?.cardStatus==='duplicate_card'?'此卡已发卡':review?'写卡结果待核对':busy?'正在提交换卡重试':rejected?'验卡失败，本张未写入':
    blocked?'写卡已暂停':preflight?preflight:active?.writeInProgress||active?.cardStatus==='writing'?'正在验卡或写卡':
    retrying?'已提交换卡重试':!batch?'正在获取写卡进度':current>1?'请放下一张卡':'请放卡';
  const hint=written?(carried?'可以取卡了。将按上方房号继续登记和下发，无需再次收银。':'可取走实卡，后续进度请在办理记录查看。'):cancelled?'请在办理记录核对已写入的卡片。':
    failure?'系统会自动查询，请勿重复收款或换卡。':registering?'请准备好已初始化的门禁卡。':
    busy?'请保持卡片放稳，等待发卡电脑回执。':
    carried && active?.reviewPending?`请放稳原卡 ${active.reviewUid||''}，按本次房号办理，不重复写卡或收费。`:
    active?.reviewPending?'请保持原卡放稳。复核通过后继续登记，不写卡、不收费。':
    prior?'本次已停止，请在当前页面核对办理进度，勿重复收款。':
    active?.cardStatus==='duplicate_card' && onRetry?'请换一张已初始化的本小区卡，放稳后点“已换卡，重新验卡”。无需重新收银。':
    active?.cardStatus==='duplicate_card'?'本次未写入，请核对原登记信息。':
    review && active?.reviewUid?`请放回原卡 ${active.reviewUid}，只读核对后继续原单。请勿重写或重新初始化。`:
    review?'可能已经写入。请保留原卡，核对原单，请勿重写或重新初始化。':
    preflight?'请保持卡片放稳，等待发卡器回执。':
    rejected?'换一张已初始化的枫桦景苑卡，放稳后重试。':
    blocked?'请核对原任务和实卡，结果未确认前请勿重写。':
    retrying||active?.writeInProgress||active?.cardStatus==='writing'?'请勿移开卡片，等待读卡器回读结果。':
    '将一张门禁卡放在读卡器上，写卡期间请勿移开。';
  const showError=!active?.reviewPending && !carried && !prior && !busy && !cancelled && !preflight;
  const reason=failure || active?.reviewMessage || (showError && (active?.lastErrorRef==='CARD_RISK'
    ?'已有大铁门权限，捷顺无登记，已停止发卡。':active?.lastErrorMessage));
  return <dialog ref={dialog} className="write-dialog" aria-labelledby={title}
    onCancel={e=>{e.preventDefault();onClose();}}>
    <header>
      <h2 id={title}><Icon name="key" size={20}/>写门禁卡</h2>
      <span>{written?`已写 ${completed.length} 张`:`第 ${current} / ${quantity} 张`}</span>
    </header>
    <div className="write-dialog-body">
      <div className="write-target"><b>{batch?.addressSnapshot || address}</b>
        <span><Icon name="laptop" size={16}/>{station}</span>
      </div>
      <div className={'write-state '+(written?'success':alert?'attention':'')} role="status" aria-live="polite">
        <div className="write-symbol">{written?<Icon name="ok-fill" size={38}/>:alert?<Icon name="warn-fill" size={38}/>:<CardMark/>}</div>
        <strong>{status}</strong>
        {active && !written && !busy && !cancelled && !prior && !active.reviewPending && !failure &&
          (active.observedIcCardNo || (!preflight && (blocked || reason))) &&
          <div className="write-observed">{active.observedIcCardNo
            ? <>本次读取 IC 卡号 <b>{active.observedIcCardNo}</b></>
            : active.reviewUid ? <>原卡 IC 卡号 <b>{active.reviewUid}</b></> : '本次未读到卡号'}</div>}
        {reason && <div className="write-reason">{reason}</div>}
        <p>{hint}</p>
        {receiptAt && !written && <time dateTime={receiptAt}>回读失败 {formatBeijingDateTime(receiptAt,'HH:mm:ss')}</time>}
        {!receiptAt && last && !written && !busy && !failure && !preflight && <time dateTime={last.createdAt}>最近回执 {formatBeijingDateTime(last.createdAt,'HH:mm:ss')}</time>}
      </div>
      {completed.map(card=><div className="write-card-number" key={card.id}>
        <span>{quantity>1?'第 '+card.sequence+' 张 · ':''}IC 卡号</span>
        <b>{card.icCardNo||'请核对原单'}</b>
        {card.legacyHouseSequence && <small>用户 {batch?.addressSnapshot}/{card.legacyHouseSequence}</small>}
      </div>)}
    </div>
    <footer>
      {written||cancelled?<button className="btn p" type="button" onClick={onClose}>{written?'完成':'关闭'}</button>:<>
        <button className="btn" type="button" onClick={onClose}>收起</button>
        {onReview && !failure && !active?.reviewPending ? <button className="btn p" type="button" disabled={busy} onClick={onReview}>{carried?'重新核对原卡':'核对原卡并续办'}</button> :onRetry && !failure && !review ? <button className="btn p" type="button" disabled={busy}
          onClick={onRetry}><Icon name="refresh" size={16}/>{busy?'提交中…':'已换卡，重新验卡'}</button>
          :onRefresh && <button className="btn" type="button" disabled={busy} onClick={onRefresh}>刷新进度</button>}
      </>}
    </footer>
  </dialog>;
}
