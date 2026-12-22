import {readerDefaults} from '@/components/access/CardDesk';
import {CardWriteDialog,preflightLabel} from './CardWriteDialog';
import {WorkstationField,readerHint} from '@/components/access/IssuanceFields';
import Icon from '@/components/Icon';
import { useEffect, useRef, useState } from 'react';
import { formatBeijingDateTime } from '@pms/shared-types';
import { can } from '@/lib/perm';
import { accessCardIssuance, request } from '@pms/api-client';
import type { AccessCardIssueBatch, AccessCardIssueItem } from '@pms/api-client/src/endpoints/access-card-issuance';
import { cardWorkstations, workstationKey, type CardWorkstation } from '@/components/access/card-workstations';

export function ReaderPicker({selected, onSelect, disabled, communityId}: {
  communityId?: number|null;
  selected: CardWorkstation | null; onSelect: (value: CardWorkstation | null) => void; disabled: boolean;
}) {
  const [stations,setStations] = useState<CardWorkstation[]>([]);
  const [message,setMessage] = useState('');
  const [pending,setPending] = useState(true);
  const [reload,setReload] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const data = await accessCardIssuance.readiness();
        const rows = cardWorkstations(data);
        const pref = communityId&&!selected ? await readerDefaults(communityId).catch(()=>null) : null;
        if (!active) return;
        setStations(rows);
        const preferred = rows.find(row=>!row.reason&&!row.resourceId&&row.id===pref?.station);
        if(!selected&&preferred)onSelect(preferred);
        setMessage(rows.length ? '' : readerHint(data));
        if (selected && !rows.some(row => !row.reason && workstationKey(row) === workstationKey(selected))) onSelect(null);
      } catch (e) {
        if (!active) return;
        setStations([]); onSelect(null); setMessage('未能读取发卡电脑，请刷新重试。'+(e instanceof Error ? e.message : ''));
      } finally {
        if (active) { setPending(false); timer = setTimeout(refresh,10000); }
      }
    }
    void refresh();
    return () => {active = false; clearTimeout(timer);};
  },[selected,onSelect,reload,communityId]);
  return <WorkstationField label="发卡电脑" stations={stations} selected={selected} onSelect={onSelect}
    disabled={disabled} pending={pending} hint={pending?'':message} onRefresh={()=>{setPending(true);setReload(v=>v+1)}}/>;
}


type ProgressProps = {
  id: number;
  station?: string;
  initial?: AccessCardIssueBatch;
  onDelivered?: (batch:AccessCardIssueBatch) => void;
  onWritten?: (batch:AccessCardIssueBatch) => void;
  writeWindow?: {open:boolean;address:string;quantity:number;onClose:()=>void;onOpen:()=>void};
};

function CardResult({batch,card,busy,run}:{
  batch:AccessCardIssueBatch;card:AccessCardIssueItem;busy:boolean;
  run:(action:()=>Promise<AccessCardIssueBatch>)=>void;
}) {
  const events=(batch.events ?? []).filter(event=>event.itemId===card.id).reverse();
  const latest=events[0];
  const written=!!card.cardCompletedAt || card.cardStatus==='card_completed';
  const registered=card.legacySyncStatus==='synced';
  const cancelled=batch.status==='cancelled';
  const replace=card.requiresCardCheck ? null : card.replacementAttempt;
  const edit=can('business','edit') && !cancelled && !batch.deliverable;
  const retrying=latest?.step==='card_retry' && !written && replace==null;
  const retryingAccess=['access_retry','access_retry_auto'].includes(latest?.step??'') && card.accessStatus==='pending';
  const name=(batch.addressSnapshot||'') + (registered && card.legacyHouseSequence ? '/'+card.legacyHouseSequence : '');
  const results=card.controllerResults ?? [];
  const offline=results.some(r=>r.status==='controller_failed' && r.deviceOffline && r.accessDatabaseWritten);
  const time=latest?.createdAt || card.accessCompletedAt || card.legacySyncedAt || card.cardCompletedAt;
  return <div className="issue-progress-row">
    <b>第 {card.sequence} 张</b>
    <div>
      {time && <time className="muted">{formatBeijingDateTime(time,'YYYY-MM-DD HH:mm:ss')}</time>}
      {written ? <>
        <div className="is-done">写卡回读成功{registered?' · 捷顺已登记':''}</div>
        <div>IC 卡号 <b>{card.icCardNo || '待核对'}</b> · 用户 <b>{name || '待核对'}</b></div>
        {!registered && !cancelled && <div>{card.legacySyncStatus==='conflict'?'捷顺登记失败，请核对捷顺中的 IC 卡号和房号。':
          card.legacySyncStatus==='waiting_retry'?'捷顺登记失败，后台等待重试':'正在后台登记捷顺门禁系统'}</div>}
        {registered && batch.projectPhase==='phase2' && !cancelled && <>
          {!results.length && <div>{card.accessStatus==='access_db_written'?'楼栋门禁库已写入，等待控制板回执':'等待楼栋门禁库写入回执'}</div>}
          {results.map((row,i)=>{
            const dbFailed=row.accessDatabaseWritten===false && row.status==='controller_failed';
            const uploaded=row.status==='controller_uploaded';
            return <div key={String(row.buildingId??i)}>
              <span className={dbFailed?'is-failed':row.accessDatabaseWritten?'is-done':''}>
                楼栋 {String(row.buildingNo??row.buildingId??'待核对')} · {dbFailed?'门禁库写入未确认，请核对门禁库':row.accessDatabaseWritten||row.status==='access_db_written'?'门禁库写入成功':'暂无独立门禁库回执'}
              </span>
              {!dbFailed && <div className={uploaded?'is-done':row.status==='controller_failed'?'is-failed':''}>
                楼栋 {String(row.buildingNo??row.buildingId??'待核对')} · {uploaded?'下发成功':retryingAccess?'已重新排队，等待控制板回执':row.deviceOffline?'控制板离线，请现场检查主板，系统每小时重试':row.status==='controller_failed'?'控制板下发失败，请核对设备后重试':'等待控制板回执'}
              </div>}
            </div>;
          })}
        </>}
        {card.lastErrorMessage && !offline && !retryingAccess && card.accessStatus!=='access_db_written' && <div className="is-failed">{card.lastErrorMessage}</div>}
        {edit && card.legacySyncStatus==='conflict' && <button className="btn sm" disabled={busy}
          onClick={()=>run(()=>request<AccessCardIssueBatch>({method:'POST',url:`/access-card-issuance/batches/${batch.id}/items/${card.id}/retry-legacy`}))}>仅继续捷顺归档</button>}
        {edit && registered && ['needs_operator','waiting_retry'].includes(card.accessStatus) && <button className="btn sm" disabled={busy}
          onClick={()=>run(()=>accessCardIssuance.retryAccessUpload(batch.id,card.id))}>重试下发</button>}
      </> : cancelled ? '已取消' : replace!=null ? <div className="issue-rejected" role="alert">
        <strong>{card.cardStatus==='duplicate_card'?'此卡已发卡，本次未写入':card.lastErrorRef==='CARD_RISK'?'已停止发卡':'验卡失败 · 本张未写入'}</strong>
        <div>{card.observedIcCardNo?'本次读取 IC 卡号 '+card.observedIcCardNo:'本次未读到卡号'}</div>
        <div>{card.lastErrorMessage}</div>
        <div>请换一张已初始化的枫桦景苑卡，放稳后重试。</div>
        {edit && <button type="button" className="btn p" disabled={busy}
          onClick={()=>run(()=>accessCardIssuance.retryCardWrite(batch.id,card.id,replace))}>{busy?'正在提交…':'已换卡，重新验卡'}</button>}
      </div> : <>
        {!card.reviewUid && card.observedIcCardNo && <div>本次读取 IC 卡号 {card.observedIcCardNo}</div>}
        {card.reviewUid && <div>原卡 {card.reviewUid} · 只读复核，不写卡、不收费</div>}
        <div>{card.reviewPending?'等待原工作站只读核对，请保持原卡放稳':card.lastErrorRef==='CARD_ORIGINAL'?'本次未重复写卡':card.cardStatus==='duplicate_card'?'此卡已发卡，本次未写入':card.requiresCardCheck||card.lastErrorRef==='STD_CARD'?'任务已暂停，请核对原任务与实卡，禁止重新写卡':
          card.preflightStatus?preflightLabel(card):card.writeInProgress?'工作站正在验卡或写卡，请勿移开卡片':retrying?'已提交换卡重试，等待写卡回执':card.cardStatus==='writing'?'正在写卡，请勿移开卡片':'等待写卡回执，请将卡放在读卡器上'}</div>
        {!card.preflightStatus && !card.reviewPending && card.lastErrorRef!=='CARD_ORIGINAL' && card.lastErrorMessage && <div className="is-failed">{card.reviewMessage||card.lastErrorMessage}</div>}
        {edit && card.reviewAttempt!=null && !card.reviewPending && <button className="btn p" disabled={busy}
          onClick={()=>run(()=>accessCardIssuance.reviewOriginal(batch.id,card.id,card.reviewAttempt!))}>核对原卡并续办</button>}
      </>}
    </div>
  </div>;
}

export function CardIssuanceProgress({id,station,initial,onWritten,onDelivered,writeWindow}:ProgressProps) {
  const [detail,setDetail]=useState<AccessCardIssueBatch|null>(initial??null);
  const [failure,setFailure]=useState('');
  const [busy,setBusy]=useState(false);
  const [refresh,setRefresh]=useState(0);
  const revision=useRef(0);
  const panel=useRef<HTMLElement>(null);
  useEffect(()=>{
    if(writeWindow?.open)return;
    panel.current?.focus({preventScroll:true});
    panel.current?.scrollIntoView({block:'start'});
  },[id,writeWindow?.open]);
  const written=!!detail?.items.length && detail.items.length===detail.quantity && detail.items.every(item=>item.cardStatus==='card_completed'||!!item.cardCompletedAt);
  const finished=detail?.deliverable || detail?.status==='cancelled';
  const settled=useRef(false);
  useEffect(()=>{
    if(detail?.deliverable && !settled.current){settled.current=true;onDelivered?.(detail);}
  },[detail,onDelivered]);
  const notified=useRef(false);
  useEffect(()=>{
    if(written && detail && !notified.current){notified.current=true;onWritten?.(detail);}
  },[written,detail,onWritten]);
  useEffect(()=>{
    if(finished || busy)return;
    const token=++revision.current;
    let timer:ReturnType<typeof setTimeout>;
    async function poll(){
      try{
        const next=await accessCardIssuance.batch(id);
        if(token!==revision.current)return;
        setDetail(next);
        setFailure('');
        if(next.deliverable || next.status==='cancelled')return;
      }catch(error){
        if(token!==revision.current)return;
        setFailure(error instanceof Error?error.message:'进度查询失败');
      }
      timer=setTimeout(poll,written?3000:1200);
    }
    void poll();
    return ()=>{revision.current++;clearTimeout(timer);};
  },[id,busy,written,finished,refresh]);
  const run=async(action:()=>Promise<AccessCardIssueBatch>)=>{
    if(busy)return;
    revision.current++;
    setBusy(true);
    setFailure('');
    try{setDetail(await action());}
    catch(error){setFailure(error instanceof Error?error.message:'提交结果待核对');}
    finally{setBusy(false);}
  };
  const rejected=detail?.items.some(item=>item.replacementAttempt!=null);
  const review=detail?.items.some(item=>item.requiresCardCheck);
  const activeCard=detail?.items.find(item=>item.replacementAttempt!=null || item.requiresCardCheck || item.writeInProgress)
    ?? detail?.items.find(item=>item.cardStatus!=='card_completed'&&!item.cardCompletedAt);
  if(writeWindow?.open){
    const attempt=activeCard?.replacementAttempt;
    const retry=activeCard && !activeCard.requiresCardCheck && attempt!=null && can('business','edit') && !finished
      ? ()=>run(()=>accessCardIssuance.retryCardWrite(id,activeCard.id,attempt)) : undefined;
    return <CardWriteDialog station={station??''} address={writeWindow.address} quantity={writeWindow.quantity}
      batch={detail} active={activeCard} written={written} failure={failure} busy={busy}
      onReview={activeCard?.reviewAttempt!=null && can('business','edit') && !finished
        ? ()=>run(()=>accessCardIssuance.reviewOriginal(id,activeCard.id,activeCard.reviewAttempt!)):undefined}
      onClose={writeWindow.onClose} onRetry={retry} onRefresh={()=>setRefresh(n=>n+1)}/>;
  }
  return <section ref={panel} tabIndex={-1} className="issue-progress" aria-label="发卡进度" aria-live="polite">
    <div className="issue-progress-head"><Icon name="cpu" size={18}/><b>任务 #{id}{station?' · '+station:''}</b>
      {writeWindow && !written && !finished && <button className="btn p" type="button" onClick={writeWindow.onOpen}>打开写卡窗口</button>}
      {!finished && <button className="btn sm" type="button" disabled={busy} onClick={()=>setRefresh(n=>n+1)}>刷新进度</button>}</div>
    <p role="status">{detail?.status==='cancelled'?'已取消':detail?.deliverable?'发卡已完成':!detail?'正在回查发卡进度…':
      written?'写卡成功，可继续办理。后台进度可在办理记录查看。':activeCard?.reviewPending?'已识别原卡，正在按本次房号续办，请保持卡片放稳':activeCard?.lastErrorRef==='CARD_ORIGINAL'?'本次未重复写卡':activeCard?.preflightStatus?preflightLabel(activeCard):rejected?'写卡已暂停，等待换卡':review?'回读结果不一致，请核对原卡':detail.status==='needs_operator'?'任务已暂停，请核对现场结果':'正在办理写卡，请等待回读结果'}</p>
    {failure && <p role="alert">{failure} · 正在重新查询原单</p>}
    {!writeWindow && detail && activeCard && <CardResult key={activeCard.id} batch={detail} card={activeCard} busy={busy} run={run}/>}
    {writeWindow && !activeCard?.reviewPending && activeCard?.lastErrorRef!=='CARD_ORIGINAL' && !activeCard?.preflightStatus && activeCard?.lastErrorMessage && <div className="is-failed">
      {activeCard.observedIcCardNo?'本次读取 IC 卡号 '+activeCard.observedIcCardNo+' · ':activeCard.reviewUid?'原卡 IC 卡号 '+activeCard.reviewUid+' · ':'本次未读到卡号 · '}{activeCard.lastErrorMessage}</div>}
    {detail?.items.filter(card=>card!==activeCard).map(card=>card.cardCompletedAt || card.cardStatus==='card_completed'
      ? <CardResult key={card.id} batch={detail} card={card} busy={busy} run={run}/>
      : <div key={card.id} className="muted">第 {card.sequence} 张 · 等待前一张写完</div>)}
  </section>;
}
