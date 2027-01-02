import { parkingChannelName, parkingReceiptNote } from '@/lib/parking-fields';
import CellDetail from '@/components/CellDetail';
import './pending-tabs.css';
import { startVisiblePolling } from '@/lib/visible-polling';
import '@/styles/fee-desk.css';
import ToneIcon from '@/components/ToneIcon';
import PendingStandaloneRenewals from '@/components/parking/PendingStandaloneRenewals';
import PendingGarageAdjustments from '@/components/parking/PendingGarageAdjustments';
import PlateReviewHandling from '@/components/parking/PlateReviewHandling';
import ParkingRequestRows from '@/components/cashier/ParkingRequestRows';
import { registrationTitle } from '@/components/cashier/RegistrationPermit';
import { formatBeijingDateTime } from '@pms/shared-types';
import { Modal } from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { accessCardIssuance, request } from '@pms/api-client';
import type { AccessCardPendingIssue, AccessCardReadiness } from '@pms/api-client';
import { accessStatusLabel, legacyStatusLabel } from '@/lib/access-card-status';
import { dayjs } from '@/lib/format';
import Icon from '@/components/Icon';
import type { IconName } from '@/components/Icon';
import { Loading, toast } from '@/components/ui';
import { can } from '@/lib/perm';
import { money } from '@/lib/format';
import { useSession } from '@/lib/auth';
import type { Intake } from '@/components/cashier/NewPlateCard';

const INTAKE_PERMISSIONS = ['business', 'family-cars', 'app:approve-business-manager', 'app:approve-manager'];

type ActionSummary = { at: string; action: string; userName?: string | null };
function RecentAction({ entry }: { entry?: ActionSummary }) {
  return entry ? <small>最近操作 · {formatBeijingDateTime(entry.at, 'MM-DD HH:mm')} · {entry.userName ? '操作人 '+entry.userName + ' · ' : ''}<CellDetail text={entry.action} title="最近操作"/></small> : null;
}
const nextStep: Record<string, string> = {
  office: '办公室核对资料并提交经理', manager: '经理核对申请后通过或退回', returned: '办公室按退回原因补正资料',
  upload: '补齐申请资料并提交', opening: '等待停车系统回执，可查看执行进度', blocked: '核对错误原因，在原申请继续办理',
  queued: '等待系统领取任务', running: '等待写入和回读结果', retry: '等待系统按计划重试',
  manual: '核对原流水和执行结果，处理后登记结果', failed: '核对失败原因，再重试原任务',
  rejected: '根据驳回原因办理退款或重新申请', dry_run: '核对演练结果后再正式办理',
  review: '经理审核收费金额与续期原因', awaiting_docs: '联系业主补交资料，再由办公室审核',
};
interface Execution {
  steps?: Array<{key:string;label:string;kind:string;status:string;operationId?:number;downloadOperationId?:number;deviceWait?:boolean;deviceTimeoutAt?:string;deviceNext?:number;receiptRead?:{queryId:number;at:string;confirmed:number[];failed:number[];pending:number[];unknown:number[]};note?:string;targetEndDate?:string}>;
  mode?: 'off' | 'dry-run' | 'on'; attempts?: number; nextAt?: string | null; lastError?: string | null;
  planned?: { vehicleId: string; previousEndDate: string; endDate: string } | null; finishedAt?: string | null;
  result?: { action?: string; systems?: string[]; endDate?: string | null } | null;
}
type DeviceStep = NonNullable<Execution['steps']>[number];
function needsGarageCheck(step: DeviceStep) {
  return step.deviceWait && step.status === 'waiting' &&
    (Boolean(step.deviceTimeoutAt) || /待确认通道\s*\d/.test(step.note ?? ''));
}
interface Txn {
  id: number; txnNo: string; serviceType: string; status: string; amountCents: number; createdAt: string;
  endDate: string | null; externalSyncStatus: string;
  snapshot?: { vehicle?: { plateNo?: string }; intake?: { id: number }; execution?: Execution; parking?: { systems?: Array<{ label: string }> };
    review?: { reason?: string; startDate?: string; endDate?: string; manualAmountCents?: number; standardAmountCents?: number; decisionReason?: string | null } } | null;
  operatorName?:string; startDate?: string | null; createdBy?: number | null;
}
type Mode = 'off' | 'dry-run' | 'on';

const ST: Record<string, { t: string; tag: string; tone: string }> = {
  queued: { t: '排队中', tag: 'acc', tone: 'blue' },
  running: { t: '执行中', tag: 'acc', tone: 'blue' },
  retry: { t: '等待自动重试', tag: 'warn', tone: 'amber' },
  manual: { t: '需人工处理', tag: 'dang', tone: 'red' },
  failed: { t: '多次失败', tag: 'dang', tone: 'red' },
  dry_run: { t: '演练（未写入）', tag: 'mute', tone: 'blue' },
  review: { t: '待经理审核', tag: 'warn', tone: 'amber' },
  rejected: { t: '已驳回', tag: 'dang', tone: 'red' },
  awaiting_docs: { t: '等业主资料', tag: 'warn', tone: 'amber' },
};
async function pendingPages<T extends { id: number }>(url: string, query: Record<string, string> = {}) {
  const rows: T[] = [];
  let beforeId: number | undefined;
  for (;;) {
    const batch: T[] = await request<T[]>({ url, query: { ...query, ...(beforeId ? { beforeId } : {}) } });
    rows.push(...batch);
    if (batch.length < 200) return rows;
    const last = batch[batch.length - 1].id;
    if (beforeId !== undefined && last >= beforeId) throw new Error('待办分页未能继续，请刷新');
    beforeId = last;
  }
}
const MODE: Record<Mode, string> = {
  on: '正式：收款后自动写入德立云，并回读核对',
  'dry-run': '演练：只读核对德立云并记下「将要写什么」，不写入。授权真车测试后切为正式',
  off: '已关闭：收款后不自动同步德立云',
};

/**
 * 待处理：执行层的真实状态（停车月租 → 德立云续期）+ 设备与现场助手异常。
 * 数据来自 /business/execution/pending；「重试」走 /business/transactions/:id/retry-sync（后端幂等：已是目标即成功，不会续两次）。
 */
export default function Pending() {
  const session = useSession();
  return <PendingQueues key={JSON.stringify([session.generation, session.actingOffice, session.access])} />;
}

function PendingQueues() {
  const canViewBusiness = can('business', 'view');
  const canViewMis=canViewBusiness||can('fees','view')||can('app:approve-business-manager','view')||can('app:approve-manager','view');
  const nav = useNavigate();
  const canViewIntakes = INTAKE_PERMISSIONS.some(key => can(key, 'view'));
  const canReviewIntakes = INTAKE_PERMISSIONS.some(key => can(key, 'edit'));
  const [intakes, setIntakes] = useState<Intake[] | null>(null);
  const [awaitingPayment, setAwaitingPayment] = useState<Intake[]>([]);
  const [awaitingSubmission, setAwaitingSubmission] = useState<Intake[]>([]);
  const [intakeError, setIntakeError] = useState('');
  const [intakeLoading, setIntakeLoading] = useState(canViewIntakes);
  const [intakeRefresh, setIntakeRefresh] = useState(0);
  useEffect(() => {
    if (!canViewIntakes) { setIntakes(null); setAwaitingPayment([]); setAwaitingSubmission([]); setIntakeError(''); setIntakeLoading(false); return; }
    let alive = true;
    let revision = 0;
    const loadIntakes = async () => {
      const current = ++revision;
      setIntakeLoading(true);
      try {
        const [rows, drafts, payments] = await Promise.all([
          pendingPages<Intake>('/vehicle-intakes', { status: 'submitted' }),
          pendingPages<Intake>('/vehicle-intakes', { status: 'waiting,reupload' }),
          pendingPages<Intake>('/vehicle-intakes', { status: 'approved', awaitingPayment: '1' }),
        ]);
        if (alive && current === revision) {
          setAwaitingPayment(payments.filter(i => i.kind === 'paid' && i.status === 'approved' && !i.transaction));
          setAwaitingSubmission(drafts.filter(i => i.status === 'waiting' || i.status === 'reupload'));
          setIntakes(rows.filter(row => row.status === 'submitted'));
          setIntakeError('');
        }
      } catch (e) {
        if (alive && current === revision) setIntakeError(e instanceof Error ? e.message : '待审核车牌读取失败');
      } finally {
        if (alive && current === revision) setIntakeLoading(false);
      }
    };
    const stop = startVisiblePolling(loadIntakes, 15000);
    return () => { alive = false; stop(); };
  }, [canViewIntakes, intakeRefresh]);
  const canViewFamily = ['family-cars', 'family-cars-approve', 'app:family-car-approve', 'app:approve-business-manager'].some(key => can(key, 'view'));
  // 门禁发卡待处理：门禁主板离线后服务端每小时自动重试，这里展示原单与下一次重试时间。
  const [cardIssues, setCardIssues] = useState<AccessCardPendingIssue[] | null>(null);
  const [cardIssuesError, setCardIssuesError] = useState('');
  useEffect(() => {
    let alive = true;
    if (!canViewBusiness) return;
    const loadCardIssues = () => {
      return accessCardIssuance.pendingIssues()
        .then((result) => { if (alive) { setCardIssues(Array.isArray(result?.rows) ? result.rows : []); setCardIssuesError(''); } })
        .catch((error) => { if (alive) setCardIssuesError(error instanceof Error && error.message ? error.message : '门禁发卡待办读取失败'); });
    };
    const stop = startVisiblePolling(loadCardIssues, 30000);
    return () => { alive = false; stop(); };
  }, [canViewBusiness]);
  type ReviewGroup = { status: string; label: string; total: number; rows: { id: number; plate: string; roomKey: string; latestAction?: ActionSummary; lastError?: string | null }[] };
  const [familyGroups, setFamilyGroups] = useState<ReviewGroup[]>([]);
  const [familyError, setFamilyError] = useState('');
  const [familyLoaded, setFamilyLoaded] = useState(false);
  useEffect(() => {
    if (!canViewFamily) return;
    let revision = 0;
    async function refresh() {
      const turn = ++revision;
      try {
        const groups = await Promise.all([['office', '办公室审核'], ['manager', '经理审核'], ['returned', '已退回办公室'], ['upload', '待上传资料'], ['opening', '正在开通']].map(async ([status, label]) => {
          const rows = new Map<number, ReviewGroup['rows'][number]>();
          let total = 0;
          for (let page = 1; ; page++) {
            const result = await request<Pick<ReviewGroup, 'rows' | 'total'>>({ url: '/family-cars', query: { status, page, pageSize: 100 } });
            total = result.total;
            for (const item of result.rows) rows.set(item.id, item);
            if (page * 100 >= total || !result.rows.length) break;
          }
          return { status, label, rows: [...rows.values()], total };
        }));
        if (turn === revision) { const opening = groups.find(group => group.status === 'opening')!;
          const blocked = opening.rows.filter(item => item.lastError && !/等待|尚未释放/.test(item.lastError));
          const failedIds = new Set(blocked.map(item => item.id));
          setFamilyGroups([...groups.filter(group => group !== opening), ...[
            { status: 'opening', label: '正在开通', rows: opening.rows.filter(item => !failedIds.has(item.id)) },
            { status: 'blocked', label: '开通受阻', rows: blocked },
          ].map(group => ({ ...group, total: group.rows.length }))]); setFamilyError(''); setFamilyLoaded(true); }
      } catch { if (turn === revision) setFamilyError('亲情车待办读取失败'); }
    }
    const stop = startVisiblePolling(refresh, 15000);
    return () => { ++revision; stop(); };
  }, [canViewFamily, intakeRefresh]);
  type PlateReview = {operatorName?:string;id:number;status:string;payload:{plate:string;newPlate:string};createdAt:string;lastError?:string;result?:{reviewedAt?:string;checkedAt?:string;revisedAt?:string;billingChoicePending?:boolean}};
  const [plateReviews,setPlateReviews]=useState<PlateReview[]>([]);
  const [plateError,setPlateError]=useState('');
  const canReadPlates=['business','app:approve-manager','app:approve-business-manager'].some(key=>can(key,'view'));
  const refreshPlates=()=>{if(canReadPlates) return request<PlateReview[]>({url:'/access-card-issuance/plate-reviews'}).then(rows=>{setPlateReviews(rows);setPlateError('');}).catch(e=>setPlateError(e instanceof Error?e.message:'换牌待办读取失败'));};
  const [confirmPlate,setConfirmPlate]=useState<number|null>(null);
  const [plateNote,setPlateNote]=useState('');
  const needsClass = (r:PlateReview) => !!r.result?.billingChoicePending || (r.status==='failed' && !!r.lastError?.startsWith('旧库换牌已回读成功，PMS 收费档位待核对'));
  const [choice,setChoice] = useState<PlateReview|null>(null);
  const [choices,setChoices] = useState<{oldClass:string|null;newClass:string|null;options:string[];revision:string}|null>(null);
  const [selectedClass,setSelectedClass] = useState('');
  const [choiceError,setChoiceError] = useState('');
  const [reloadChoices,setReloadChoices] = useState(0);
  const prompted = useRef(new Set<number>());
  useEffect(()=>{
    if (!choice) return;
    let active = true;
    setChoices(null);setChoiceError('');setSelectedClass('');
    request<NonNullable<typeof choices>>({url:'/access-card-issuance/plate-reviews/'+choice.id+'/billing-choice'})
      .then(data=>{if(active)setChoices(data);}).catch(e=>{if(active)setChoiceError(e instanceof Error?e.message:'读取收费类别失败');});
    return ()=>{active=false;};
  },[choice,reloadChoices]);
  const [handlingId,setHandlingId]=useState<number|null>(null);
  const handling=plateReviews.find(row=>row.id===handlingId);
  const plateRows=(status:string)=>plateReviews.filter(r=>r.status===status).map(r=><div className="pendRow" key={'plate-'+r.id}>
    <div className="pm"><b>变更车牌 {r.payload.plate} → {r.payload.newPlate}</b>
    <div className="pending-next">{status==='review'?'下一步 · 经理核对新旧车牌后审核':status==='approved'?(r.lastError || '已通过 · 等待车库回读'):(r.lastError?'需核对 · '+r.lastError:'缺少具体回执，请打开处理详情查看各车库执行情况')}</div>
    <RecentAction entry={{userName:r.operatorName,at:r.result?.checkedAt || r.result?.reviewedAt || r.result?.revisedAt || r.createdAt,action:r.result?.checkedAt?'系统核对换牌回执':r.result?.reviewedAt?'经理审核通过':r.result?.revisedAt?'已更正新车牌':'提交换牌申请'}} /></div>
    <button className="btn sm" onClick={()=>setHandlingId(r.id)}>{canReview?'修改 / 处理':'查看处理详情'}</button>
    {needsClass(r) && canReview && <button className="btn sm p" onClick={()=>setChoice(r)}>选择收费类别</button>}
    {status==='failed' && !needsClass(r) && canReview && (confirmPlate!==r.id
      ? <button className="btn sm" onClick={()=>{setConfirmPlate(r.id);setPlateNote('');}}>人工确认</button>
      : <form onSubmit={async event=>{
        event.preventDefault();
        if (!plateNote.trim() || busy!==null) return;
        setBusy(r.id);
        try {
          await request({method:'POST',url:'/access-card-issuance/plate-reviews/'+r.id+'/confirm',data:{note:plateNote.trim()}});
          setConfirmPlate(null);refreshPlates();toast('已记录人工核对结果并办结');
        } catch(e){toast(e instanceof Error?e.message:'确认失败');} finally {setBusy(null);}
      }}>
        <label>现场核对结果<input required maxLength={500} value={plateNote} onChange={e=>setPlateNote(e.target.value)} placeholder="请记录新牌、原车位、车库授权及有效期的核对结果" /></label>
        <button type="submit" className="btn sm p" disabled={busy!==null || !plateNote.trim()}>已核对，确认办结</button>
        <button type="button" className="btn sm" disabled={busy!==null} onClick={()=>setConfirmPlate(null)}>取消</button>
      </form>)}
    {status==='review' && canReview && [true,false].map(approve=><button key={String(approve)} className="btn sm" disabled={busy!==null} onClick={async()=>{
      setBusy(r.id);try{await request({method:'POST',url:'/access-card-issuance/plate-reviews/'+r.id+'/decision',data:{approve,newPlate:r.payload.newPlate}});refreshPlates();}catch(e){toast(e instanceof Error?e.message:'审核失败');}finally{setBusy(null);}
    }}>{approve?'审核通过':'驳回'}</button>)}</div>);
  const [txns, setTxns] = useState<Txn[] | null>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [ready, setReady] = useState<AccessCardReadiness | null>(null);
  const [busy, setBusy] = useState<number | null>(null);

  // 收费类经理审核：新 key 或拆分前的旧 key 任一命中
  const canReview = can('app:approve-business-manager', 'edit') || can('app:approve-manager', 'edit');
  useEffect(()=>{
    if (!canReview || choice || handlingId!==null) return;
    const next = plateReviews.find(row=>needsClass(row) && !prompted.current.has(row.id));
    if (next) {prompted.current.add(next.id);setChoice(next);}
  },[plateReviews,canReview,choice,handlingId]);
  const [reviews, setReviews] = useState<Txn[]>([]);
  const [rejecting, setRejecting] = useState<{ id: number; reason: string } | null>(null);
  const [executionError, setExecutionError] = useState(false);
  const [reviewError, setReviewError] = useState(false);
  const [deviceError, setDeviceError] = useState(false);
  const load = async () => {
    const reads: Promise<unknown>[] = [];
    const plates = refreshPlates();
    if (plates) reads.push(plates);
    if (canReadPlates) reads.push(request<Txn[]>({ url: '/business/reviews' }).then(rows => { setReviews(rows); setReviewError(false); }).catch(() => setReviewError(true)));
    if (canViewBusiness) {
      reads.push(pendingPages<Txn>('/business/execution/pending').then(rows => { setTxns(rows); setExecutionError(false); }).catch(() => setExecutionError(true)));
      reads.push(request<{ mode: Mode }>({ url: '/business/execution/mode' }).then((r) => setMode(r.mode)).catch(() => setMode(null)));
      reads.push(accessCardIssuance.readiness().then(result => { setReady(result); setDeviceError(false); }).catch(() => setDeviceError(true)));
    }
    await Promise.all(reads);
  };
  useEffect(() => startVisiblePolling(load, 15000), [canReadPlates, canViewBusiness]);

  const groups = useMemo(() => {
    const l = txns ?? [];
    return {
      needHand: l.filter((t) => t.externalSyncStatus === 'manual' || t.externalSyncStatus === 'failed' || t.externalSyncStatus === 'rejected'),
      review: [...new Map([...l.filter((t) => t.externalSyncStatus === 'review'), ...reviews].map((t) => [t.id, t])).values()],
      inFlight: l.filter((t) => ['queued', 'running', 'retry'].includes(t.externalSyncStatus)),
      dry: l.filter((t) => t.externalSyncStatus === 'dry_run'),
      // Same paid intake may still have an awaiting_docs transaction after upload.
      // Only deduplicate against a successfully refreshed submitted-intake list.
      docs: l.filter((t) => t.externalSyncStatus === 'awaiting_docs' && (intakeError || !canViewIntakes || ![...(intakes ?? []), ...awaitingSubmission].some(i => i.id === t.snapshot?.intake?.id))),
    };
  }, [txns, reviews, intakes, awaitingSubmission, intakeError, canViewIntakes]);
  const badAgents = useMemo(() => (ready?.agents ?? []).filter((a) => a.status !== 'online'), [ready]);
  const deliyunDown = ready?.deliyun && ready.deliyun.configured && !ready.deliyun.connected;

  const decide = async (t: Txn, approve: boolean, reason?: string) => {
    setBusy(t.id);
    try {
      await request({ method: 'POST', url: `/business/transactions/${t.id}/${approve ? 'approve' : 'reject'}`, data: { reason } });
      toast(approve ? '已通过，系统开始续期' : '已驳回，已通知收款人'); setRejecting(null); setTimeout(load, 800);
    } catch (e) { toast(e instanceof Error ? e.message : '操作失败'); }
    finally { setBusy(null); }
  };

  const retry = async (t: Txn) => {
    setBusy(t.id);
    try { await request({ method: 'POST', url: `/business/transactions/${t.id}/retry-sync` }); toast('已按原收款流水继续办理'); setTimeout(load, 1500); }
    catch (e) { toast(e instanceof Error ? e.message : '重试失败'); }
    finally { setBusy(null); }
  };

  // 自动执行转人工的单：在停车系统里人工办好后登记，留审计
  const [renewalVisible,setRenewalVisible]=useState<number|null>(null);
  const [garageVisible,setGarageVisible]=useState<number|null>(null);
  const [misVisible,setMisVisible]=useState<number|null>(null);
  const [entryTab]=useState(()=>new URLSearchParams(location.search).has('parkingRequest')?'mis':location.hash.replace(/^#pending-/,''));
  const [pickedTab,setPickedTab]=useState<string>();
  const selected = pickedTab ?? entryTab;
  const [doneFor, setDoneFor] = useState<{ id: number; note: string } | null>(null);
  const markDone = async (t: Txn, note: string) => {
    setBusy(t.id);
    try { await request({ method: 'POST', url: `/business/transactions/${t.id}/manual-done`, data: { note } }); toast('已登记为人工办好'); setDoneFor(null); setTimeout(load, 800); }
    catch (e) { toast(e instanceof Error ? e.message : '登记失败'); }
    finally { setBusy(null); }
  };

  if (canViewBusiness && txns === null && ready === null && !executionError && !deviceError) return <Loading />;

  const familyGroup = (status: string) => canViewFamily ? familyGroups.find(group => group.status === status) : undefined;
  const managerCount = plateReviews.filter(r=>r.status==='review').length + groups.review.length + (familyGroup('manager')?.total ?? 0);
  const familyRows = (status: string) => {
    const group = familyGroup(status);
    if (!group?.total) return null;
    return <>
      {group.rows.map(item => <div className="pendRow" key={item.id}>
        <div className="pi ic amber"><Icon name="car" /></div>
        <div className="pm"><b>亲情车 {item.plate} <span className="tag warn">{group.label}</span></b>
          <small>{item.roomKey} · 申请 #{item.id}{item.lastError ? <CellDetail text={item.lastError} title="申请异常详情"/> : null}</small>
          <div className="pending-next">下一步 · {nextStep[status]}</div>
          <RecentAction entry={item.latestAction} /></div>
        <button className="btn sm" aria-label={`查看亲情车申请 ${item.plate}`} onClick={() => nav('/family-cars?detail=' + item.id + '&plate=' + encodeURIComponent(item.plate))}>{status==='blocked'?'处理未完成的开通步骤':status==='returned'?'修改被退回的资料':'查看申请'}</button>
      </div>)}
      {group.total > group.rows.length && <button className="btn sm" onClick={() => nav('/family-cars?status=' + status)}>查看全部 {group.total} 笔亲情车申请</button>}
    </>;
  };
  const stats = [
    ...(canViewIntakes || familyGroup('office')?.total || (canViewFamily && pickedTab==='office') ? [{ icon: 'car' as IconName, tone: 'amber', v: intakeError ? '—' : canViewIntakes && intakes === null ? '…' : (intakes?.length??0) + (familyGroup('office')?.total ?? 0), section: 'office', k: '待审车牌' }] : []),
    ...(canViewMis?[{section:'mis',k:'停车收费',v:misVisible===null?'…':misVisible}]:[]),
    ...(canViewBusiness?[{section:'renewal',k:'单独续期',v:renewalVisible??'…'},{section:'garage',k:'车库授权',v:garageVisible??'…'}]:[]),
    {icon:'key' as IconName,tone:'red',v:cardIssues?.length??0,section:'access-cards',k:'门禁发卡'},
    { icon: 'wallet' as IconName, tone: 'blue', v: awaitingPayment.length, section: 'payment', k: '待收款' },
    ...(familyGroup('returned')?.total || (canViewFamily && pickedTab==='returned') ? [{icon: 'file' as IconName, tone: 'amber', v: familyGroup('returned')?.total ?? 0, section: 'returned', k: '待补正'}] : []),
    { icon: 'clock' as IconName, tone: 'amber', v: canViewFamily && (familyError || !familyLoaded) ? '—' : managerCount, section: 'manager', k: '待经理审核' },
    { icon: 'file' as IconName, tone: 'amber', v: groups.docs.length + awaitingSubmission.length + (familyGroup('upload')?.total ?? 0), section: 'docs', k: '待提交资料' },
    { icon: 'alert' as IconName, tone: 'red', v: plateReviews.filter(r=>r.status==='failed').length + groups.needHand.length + (familyGroup('blocked')?.total ?? 0), section: 'manual', k: '需人工处理' },
    { icon: 'refresh' as IconName, tone: 'blue', v: plateReviews.filter(r=>r.status==='approved').length + groups.inFlight.length + (familyGroup('opening')?.total ?? 0), section: 'running', k: '执行中 / 排队' },
    { icon: 'check' as IconName, tone: 'amber', v: groups.dry.length, section: 'dry', k: '演练待正式写入' },
    { icon: 'cpu' as IconName, tone: 'red', v: badAgents.length + (deliyunDown ? 1 : 0), section: 'devices', k: '设备 / 助手异常' },
  ];
  // 手动选中的分类在本页保留，即使最后一笔刚办完或轮询后归零。
  const tabs = stats.filter(t => t.v !== 0 || t.section === pickedTab
    || (t.section === 'office' && canViewIntakes)
    || (t.section === selected && (['garage','renewal'].includes(selected) || (selected === 'docs' && canViewIntakes))));
  const active = tabs.find(t => t.section === selected)?.section
    ?? tabs.find(t => t.section === 'office')?.section
    ?? tabs.find(t => typeof t.v === 'number' && t.v > 0)?.section
    ?? tabs[0]?.section;
  const hasAny = (canViewBusiness && (garageVisible!==0 || renewalVisible!==0)) || (canViewMis && misVisible!==0) || plateReviews.length || plateError || executionError || reviewError || deviceError || (canViewBusiness && (txns === null || ready === null || cardIssues === null)) || (canViewFamily && (!familyLoaded || familyError || familyGroups.some(group => group.total))) || (canViewIntakes && (intakeLoading || intakeError || intakes?.length || awaitingPayment.length || awaitingSubmission.length)) || groups.review.length || groups.docs.length || groups.needHand.length || groups.inFlight.length || groups.dry.length || badAgents.length || deliyunDown || (cardIssues?.length ?? 0) || cardIssuesError;

  const garageWait = new Map<string, number>();
  const garageChecks = new Set<string>();
  const registrationWait = new Set<string>();
  for (const txn of groups.inFlight) {
    const labels = new Set<string>();
    for (const step of txn.snapshot?.execution?.steps ?? []) {
      if (!step.deviceWait || step.status !== 'waiting') continue;
      labels.add(step.label);
      if (step.key.startsWith('registration:')) registrationWait.add(step.label);
      if (needsGarageCheck(step)) garageChecks.add(step.label);
    }
    for (const label of labels) garageWait.set(label, (garageWait.get(label) ?? 0) + 1);
  }
  const row = (t: Txn) => {
    const s = ST[t.externalSyncStatus] || ST.queued;
    const ex = t.snapshot?.execution;
    const plate = t.snapshot?.vehicle?.plateNo || '';
    const canRetry = ['manual', 'failed', 'dry_run', 'retry'].includes(t.externalSyncStatus);
    const deviceWait = ex?.steps?.some(step => step.deviceWait && step.status === 'waiting');
    const timeout = ex?.steps?.some(needsGarageCheck);
    let why = '';
    const localProblem = !t.snapshot?.intake && ['manual','failed'].includes(t.externalSyncStatus) &&
      ex?.steps?.find(step=>step.kind==='local' && ['manual','failed'].includes(step.status) &&
        /Ambiguous withdrawal|待撤销任务|旧库到期日/.test(step.note || ex.lastError || ''));
    const sameRenewal = localProblem && plate && t.endDate && txns?.some(other=>other.id!==t.id &&
      other.snapshot?.vehicle?.plateNo===plate && other.endDate===t.endDate &&
      other.snapshot.execution?.steps?.some(step=>step.kind==='local' && step.label===localProblem.label));
    const rv = t.snapshot?.review;
    if (t.externalSyncStatus === 'awaiting_docs') why = '新办车牌：款已收，等业主扫码填车牌、上传资料，办公室审核通过后自动办理';
    else if (t.externalSyncStatus === 'review' && rv) why = `非标准续期 ${rv.startDate}~${rv.endDate} · 实收 ${money((rv.manualAmountCents ?? t.amountCents) / 100)}（按标准 ${money((rv.standardAmountCents ?? 0) / 100)}）· 原因：${rv.reason || '—'}`;
    else if (t.externalSyncStatus === 'rejected') why = `驳回原因：${rv?.decisionReason || '—'}。款已收、未续期，请按原因退款或重新办理`;
    else if (t.externalSyncStatus === 'dry_run' && ex?.result?.action === 'add_vehicle') why = `演练：将在 ${(ex.result.systems || []).join('、') || '所选车库'} 新增车牌，有效期至 ${ex.result.endDate || t.endDate}`;
    else if (t.externalSyncStatus === 'dry_run' && ex?.planned) why = `将把德立云到期日 ${ex.planned.previousEndDate} → ${ex.planned.endDate}`;
    else if (deviceWait) why = '';
    else if (ex?.lastError) why = ex.lastError;
    else if (t.externalSyncStatus === 'retry' && ex?.nextAt) why = `第 ${ex.attempts} 次未成功，${formatBeijingDateTime(ex.nextAt, 'HH:mm')} 自动再试`;
    else if (t.externalSyncStatus === 'queued' || t.externalSyncStatus === 'running') why = '正在写入停车库（本次勾选的车库系统），完成后自动回读核对到期日';
    return (
      <div key={t.id} className="pendRow">
        <div className={`pi ic ${s.tone}`}><Icon name="car" /></div>
        <div className="pm">
          <b>{t.snapshot?.intake ? '新办车牌' : '停车续期'} {plate} <span className={`tag ${timeout ? 'warn' : s.tag}`}>{timeout ? '设备确认超时' : deviceWait ? '等待设备确认' : s.t}</span></b>
          {localProblem ? <>
            <div className="pending-next">{localProblem.label}续期未完成，申请续至 {t.endDate || '待核对'}。</div>
            <small>{t.amountCents===0?'本次无需缴费':t.status==='paid'?'已收款，请勿再次收费':'请先核对收款记录'} · 办理时间 {formatBeijingDateTime(t.createdAt,'MM-DD HH:mm')}</small>
            {sameRenewal && <div className="pending-next">同一车牌和日期有多笔申请，请先核对，只选一笔继续。</div>}
          </> : <>
          <div className="pending-next">下一步 · {deviceWait ? '系统先核对各通道回执，二期只补发明确失败的设备，无需重复续费' : nextStep[t.externalSyncStatus]}</div>
          <small>{t.txnNo} · 续至 {t.endDate || '—'} · 收款 {formatBeijingDateTime(t.createdAt, 'MM-DD HH:mm')}{why ? <> · <span className="why"><CellDetail text={parkingReceiptNote(why)} title="办理说明"/></span></> : null}</small>
          </>}
          {ex?.steps?.map(step=>localProblem && step===localProblem ?
            <div key={step.key}>
              <small>{/旧库到期日/.test(step.note || '') ?
                '上次查询时，停车系统显示的到期日为 '+(step.note?.match(/旧库到期日\s*(\d{4}-\d{2}-\d{2})/)?.[1] || '待核对')+'，与申请日期不一致。' :
                '停车系统里有未处理完的旧记录。为避免误开通其他车库，系统暂停了续期。无需撤销现有权限。'}</small>
              <small>请先查看车辆档案。车库正确、日期还没更新时，点“继续续期”。日期已更新时，请勿再办。</small>
            </div> : <div key={step.key} className="pending-next"><b>{step.label}</b> · {{
            done:'已完成',waiting:'等待原任务回执',pending:'待执行',manual:'需人工核对',failed:'执行未完成',dry_run:'演练完成'
          }[step.status] || step.status}{step.operationId?' · 原任务 #'+step.operationId:''}{step.downloadOperationId?' · 通道下发 #'+step.downloadOperationId:''}
            {step.note && <small>{parkingReceiptNote(step.note)}</small>}
            {step.receiptRead && <small className="garage-recheck">
              <span>只读复查 #{step.receiptRead.queryId} · {formatBeijingDateTime(step.receiptRead.at, 'MM-DD HH:mm:ss')}</span>
              {([['已确认',step.receiptRead.confirmed],['处理中',step.receiptRead.pending],['失败',step.receiptRead.failed],['待核对',step.receiptRead.unknown]] as const)
                .map(([label, ids])=>ids.map(id=>
                  <span key={id} style={{whiteSpace:'nowrap'}}>{parkingChannelName(id)} · {label}</span>))}
            </small>}
            {needsGarageCheck(step) && <small className="garage-recheck">
              {step.deviceTimeoutAt && <span>上次超时 {formatBeijingDateTime(step.deviceTimeoutAt, 'MM-DD HH:mm:ss')}</span>}
              {step.deviceNext && <span>下次复查 {formatBeijingDateTime(step.deviceNext, 'MM-DD HH:mm:ss')}</span>}
            </small>}
            {['manual','failed'].includes(step.status) && <small>{step.downloadOperationId?'请检查现场下载服务及授权通道，再继续设备确认。':
              step.kind==='deliyun'?'请对照人防车辆档案中的车牌和到期日，修正后继续原流水。':'请核对原车辆的房号、类别、到期日和旧库回执。'}</small>}
          </div>)}
          {plate && deviceWait && canViewBusiness && ex?.steps?.some(step=>step.deviceWait && step.key.includes('parking2')) &&
            <Link className="btn sm" to={'/vehicles?receipts=1&plate='+encodeURIComponent(plate)}><Icon name="search" size={15}/>只查设备回执</Link>}
          {plate && canViewBusiness && <Link className="btn sm" to={'/vehicles?plate='+encodeURIComponent(plate)}>核对 / 修改车辆档案</Link>}
          {t.externalSyncStatus==='rejected' && <Link className="btn sm" to={'/records?q='+encodeURIComponent(t.txnNo)}>核对原收款与退款</Link>}
          {localProblem ? <small>办理人 {t.operatorName||'未记录'} · <Link to={'/records?q='+encodeURIComponent(t.txnNo)}>查看办理记录</Link></small> : <><small>收款人 {t.operatorName||'未记录'}</small><RecentAction entry={ex?.finishedAt ? { at: ex.finishedAt, action: ex.lastError || s.t } : { at: t.createdAt, action: '登记收款' }} /></>}
        </div>
        {t.externalSyncStatus === 'review' && canReview ? (
          rejecting?.id === t.id ? (
            <div style={{ display: 'flex', gap: 6 }}>
              <input className="in" style={{ height: 36, width: 220 }} autoFocus placeholder="驳回原因（必填）" value={rejecting.reason} onChange={(e) => setRejecting({ id: t.id, reason: e.target.value })} />
              <button className="btn sm d" disabled={busy === t.id || !rejecting.reason.trim()} onClick={() => void decide(t, false, rejecting.reason.trim())}>确认驳回</button>
              <button className="btn sm" onClick={() => setRejecting(null)}>取消</button>
            </div>
          ) : (
            <div style={{ display: 'flex', gap: 6 }}>
              <button className="btn sm p" disabled={busy === t.id} onClick={() => void decide(t, true)}><Icon name="check" size={16} />通过</button>
              <button className="btn sm" disabled={busy === t.id} onClick={() => setRejecting({ id: t.id, reason: '' })}>驳回</button>
            </div>
          )
        ) : null}
        {canRetry && can('business','edit') ? <button className="btn sm" disabled={busy === t.id} onClick={() => retry(t)}><Icon name="refresh" size={16} />{t.externalSyncStatus === 'dry_run' ? '按原单正式执行' : localProblem ? '继续续期' : '继续未完成步骤'}</button> : null}
        {can('business','edit') && !ex?.steps?.some(step=>step.kind==='local' && step.status!=='done') && ['manual', 'failed'].includes(t.externalSyncStatus) ? (doneFor?.id === t.id ? (
          <div className="desk-manual">
            <input className="in" aria-label="人工办结说明" style={{ height: 36, width: 240 }} autoFocus placeholder="在哪个系统怎么办好的（记入日志）" value={doneFor.note} onChange={(e) => setDoneFor({ id: t.id, note: e.target.value })} />
            <button className="btn sm p" disabled={busy === t.id || !doneFor.note.trim()} onClick={() => void markDone(t, doneFor.note.trim())}>确认</button>
            <button className="btn sm" onClick={() => setDoneFor(null)}>取消</button>
          </div>
        ) : <button className="btn sm" disabled={busy === t.id} onClick={() => setDoneFor({ id: t.id, note: '' })}><Icon name="check" size={16} />已人工办好</button>) : null}
      </div>
    );
  };

  return (
    <div className="fee-desk pending-desk">
      {handling && <PlateReviewHandling key={handling.id} row={handling} canEdit={canReview} vehicleAccess={canViewBusiness}
        choose={needsClass(handling) && canReview ? ()=>{setHandlingId(null);setChoice(handling);} : undefined}
        onClose={()=>setHandlingId(null)} onSaved={refreshPlates}/>}
      <Modal open={!!choice} title="选择新车牌收费类别" okText="确认并继续换牌" cancelText="稍后处理"
        confirmLoading={busy!==null} okButtonProps={{disabled:!choices || !selectedClass || !!choiceError}}
        closable={busy===null} maskClosable={false} keyboard={busy===null} cancelButtonProps={{disabled:busy!==null}}
        onCancel={()=>{if(busy===null)setChoice(null);}}
        onOk={async()=>{
          if(!choice || !choices || !selectedClass || busy!==null)return;
          setBusy(choice.id);
          try {
            await request({method:'POST',url:'/access-card-issuance/plate-reviews/'+choice.id+'/billing-choice',
              data:{vehicleClass:selectedClass,revision:choices.revision}});
            setChoice(null);refreshPlates();toast('收费类别已保存，原换牌单继续办理');
          }catch(e){setChoiceError(e instanceof Error?e.message:'保存失败');}finally{setBusy(null);}
        }}>
        <p>{choice?.payload.plate} → {choice?.payload.newPlate}</p>
        {choices ? <>
          <p>旧牌收费类别：{choices.oldClass || '未设置'}　新牌收费类别：{choices.newClass || '未设置'}</p>
          <label>新牌采用的收费类别 <select className="in" value={selectedClass} disabled={busy!==null} onChange={e=>setSelectedClass(e.target.value)}>
            <option value="">请选择</option>{choices.options.map(option=><option key={option}>{option}</option>)}
          </select></label>
          {!choices.options.length && <p role="alert">当前管理范围没有启用的停车收费类别。</p>}
        </> : !choiceError && <p role="status">正在读取收费类别…</p>}
        {choiceError && <p role="alert">{choiceError} <button className="btn sm" onClick={()=>setReloadChoices(n=>n+1)}>重新读取</button></p>}
      </Modal>
      <div className="ph" style={{ marginBottom: 14 }}>
        <div><div className="h1row"><ToneIcon kind="tasks"/><h1>待处理</h1></div><p>选择待办类别，查看原单和下一步操作。</p></div>
        {canViewBusiness&&<button className="btn" onClick={()=>nav('/records')}><Icon name="receipt"/>办理记录</button>}
      </div>

      <nav role="tablist" aria-label="待办类别" className="queue-tabs">
        {tabs.map(t=><button key={t.section} id={'tab-'+t.section} type="button" role="tab" className="stat" aria-controls={'queue-'+t.section}
          aria-selected={active===t.section} tabIndex={active===t.section?0:-1} onClick={()=>setPickedTab(t.section)}
          onKeyDown={e=>{
            const i=tabs.indexOf(t);
            const next=({ArrowRight:i+1,ArrowLeft:i-1,Home:0,End:tabs.length-1} as Record<string,number>)[e.key];
            if(next===undefined)return;
            e.preventDefault();
            const id=tabs[(next+tabs.length)%tabs.length].section;
            setPickedTab(id);document.getElementById('tab-'+id)?.focus();
          }}>{t.k}<span className="v">{t.v}</span></button>)}
      </nav>
      {pickedTab && active === pickedTab && tabs.some(t => t.section === active && t.v === 0)
        && !(canViewIntakes && (active === 'office' || active === 'docs'))
        && <p role="status" className="muted">当前分类暂无待处理事项</p>}

      <div role="tabpanel" id="queue-renewal" aria-labelledby="tab-renewal" hidden={active!=='renewal'}>
      {canViewBusiness && <PendingStandaloneRenewals onVisible={setRenewalVisible}/>}
      </div>
      <div role="tabpanel" id="queue-garage" aria-labelledby="tab-garage" hidden={active!=='garage'}>
      {canViewBusiness && <PendingGarageAdjustments onVisible={setGarageVisible}/>}
      </div>
      <div role="tabpanel" id="queue-mis" aria-labelledby="tab-mis" hidden={active!=='mis'}>
      {canViewMis && <ParkingRequestRows pending onVisible={setMisVisible} />}
      </div>

      {(executionError || reviewError || deviceError) && <p role="alert">部分待办读取失败：{[executionError && '收款执行', reviewError && '经理审核', deviceError && '设备状态'].filter(Boolean).join('、')}。<button className="btn sm" onClick={load}>重新读取</button></p>}
      {plateError && <p role="alert">换牌待办：{plateError}</p>}
      {cardIssuesError && <p role="alert">门禁发卡待办：{cardIssuesError}<button className="btn sm" style={{ marginLeft: 10 }} onClick={() => nav('/access-cards')}>去发卡页查看</button></p>}
      <div role="tabpanel" id="queue-access-cards" aria-labelledby="tab-access-cards" hidden={active!=='access-cards'}>
      {cardIssues?.length ? <section id="pending-access-cards" aria-label="门禁发卡待处理">
        <div className="secTitle"><Icon name="key" size={18} style={{ color: 'var(--warn)' }} />门禁发卡待处理</div>
        <p className="muted">门禁主板离线时卡片已写入并登记，权限下发会每小时自动重试；已成功的步骤不会重做。</p>
        {cardIssues.map((issue) => {
          const access = accessStatusLabel(issue.accessStatus, issue.controllerResults ?? []);
          const legacy = legacyStatusLabel(issue.legacySyncStatus);
          return (
            <div className="pendRow" key={`access-${issue.itemId}`} style={{ flexWrap: 'wrap' }}>
              <div className="pm" style={{ flex: '1 1 240px', minWidth: 0, overflowWrap: 'anywhere' }}>
                <b>{issue.roomLabel} · 第 {issue.sequence} 张 <span className={`tag ${access.tone}`}>{access.text}</span></b>
                <div className="pending-next">下一步 · {issue.offlineBuildings.length
                  ? `门禁主板离线（${issue.offlineBuildings.join('、')} 号楼），${issue.nextRetryAt ? '请现场检查主板，系统将按下列时间重试' : issue.accessStatus==='pending' ? '下发已重新排队，等待助手回执' : '请在原批次核对处理进度'}`
                  : issue.legacySyncStatus==='conflict'?'请核对捷顺中的 IC 卡号和房号，进入原批次后点「仅继续捷顺归档」':issue.legacySyncStatus==='waiting_retry'?'捷顺归档已排队，请在原批次核对归档回执':'核对失败原因，在发卡页只重试未完成步骤'}</div>
                <small>操作人 {(issue as AccessCardPendingIssue & {operatorName?:string}).operatorName||'未记录'}</small><small>IC {issue.icCardNo || '—'}{issue.wgCardNo ? ` · WG ${issue.wgCardNo}` : ''} · 捷顺 {legacy.text} · 尝试 {issue.attempts} 次{issue.lastAutoRetryAt ? ` · 上次自动重试 ${formatBeijingDateTime(issue.lastAutoRetryAt, 'MM-DD HH:mm')}` : ''}{issue.nextRetryAt ? ` · 下次自动重试 ${formatBeijingDateTime(issue.nextRetryAt, 'MM-DD HH:mm:ss')}` : ''}</small>
                {issue.lastError ? <small style={{ color: 'var(--dang)' }}><CellDetail text={issue.lastError} title="门禁异常详情"/></small> : null}
              </div>
              <button className="btn sm" style={{ marginLeft: 'auto' }} onClick={() => nav('/access-cards?batchId='+issue.batchId)}>处理原发卡批次</button>
            </div>
          );
        })}
      </section> : null}
      </div>
      {canViewFamily && familyError && <p role="alert">{familyError} <button className="btn sm" onClick={() => setIntakeRefresh(n => n + 1)}>重试</button></p>}
      {canViewFamily && !familyLoaded && !familyError && <Loading />}
      <div role="tabpanel" id="queue-manual" aria-labelledby="tab-manual" hidden={active!=='manual'}>
      {plateReviews.some(r=>r.status==='failed') || groups.needHand.length || familyGroup('blocked')?.total ? <><div id="pending-manual" className="secTitle"><Icon name="alert" size={18} style={{ color: 'var(--dang)' }} />需人工处理</div>{groups.needHand.map(row)}{familyRows('blocked')}{plateRows('failed')}</> : null}
      </div>
      <div role="tabpanel" id="queue-payment" aria-labelledby="tab-payment" hidden={active!=='payment'}>
      {awaitingPayment.length > 0 && <section id="pending-payment" aria-label="待收款"><h2 className="secTitle"><Icon name="wallet"/>待收款</h2>
        {awaitingPayment.map(i => <div className="pendRow" key={i.id}>
          <div className="pi ic blue"><Icon name="wallet"/></div><div className="pm"><b>{i.plate} <span className="tag warn">资料已通过 · 待收款</span></b>
            <div className="pending-next">下一步 · 核对金额，在原登记收款</div>
            <small>{i.houseLabel} · 登记 #{i.id}</small><RecentAction entry={i.log?.slice(-1)[0]} /></div>
          <button className="btn sm" onClick={() => nav('/cashier?intakeId=' + i.id)}>查看原登记</button>
        </div>)}</section>}
      </div>
      <div role="tabpanel" id="queue-returned" aria-labelledby="tab-returned" hidden={active!=='returned'}>
      {familyGroup('returned')?.total ? <section id="pending-returned" aria-label="待补正"><h2 className="secTitle"><Icon name="edit"/>待补正</h2>{familyRows('returned')}</section> : null}
      </div>
      <div role="tabpanel" id="queue-docs" aria-labelledby="tab-docs" hidden={active!=='docs'}>
      {(canViewIntakes || groups.docs.length > 0 || !!familyGroup('upload')?.total) && <section id="pending-docs" aria-label="待提交资料" style={{ marginBottom: 18 }}>
        <h2 className="secTitle"><Icon name="file" size={18}/>待提交资料</h2>
        {familyRows('upload')}{groups.docs.map(row)}
        {awaitingSubmission.map(i => <div className="pendRow" key={i.id} style={{padding:12,marginBottom:8}}>
          <div className="pi ic amber"><Icon name="file"/></div><div className="pm"><b>{registrationTitle(i.kind)} #{i.id}</b> · {i.houseLabel} {i.plate}
          <div className="pending-next">下一步 · {i.status === 'reupload' ? '按退回原因补正并重新提交' : '填写并提交登记资料'}</div>
          <RecentAction entry={i.log?.slice(-1)[0] ?? { at: i.createdAt, action: '创建登记' }} /></div>
          <div>{i.status === 'reupload' ? '待补交资料' : '待提交资料'}{!i.qrValid ? ' · 二维码已过期，可在原单重新生成' : ''}
            <button className="btn sm" style={{marginLeft:12}} onClick={()=>nav('/plates?intakeId=' + i.id)}>{canReviewIntakes ? '继续办理' : '查看申请'}</button>
          </div>
        </div>)}
        {!groups.docs.length && !familyGroup('upload')?.total && !awaitingSubmission.length && <div className="muted">{intakeError ? '待提交资料读取失败，请刷新重试' : intakeLoading ? '正在读取待提交资料…' : '暂无待提交资料'}</div>}
      </section>}
      </div>
      <div role="tabpanel" id="queue-office" aria-labelledby="tab-office" hidden={active!=='office'}>
      {canViewIntakes || familyGroup('office')?.total ? (
        <section id="pending-office" aria-label="新办车牌待审核资料" style={{ marginBottom: 18 }}>
          <div className="secTitle" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
            <Icon name="file" size={18} style={{ color: 'var(--warn)' }} />新办车牌待审核资料
            <button className="btn sm" aria-label="刷新待审核车牌" disabled={intakeLoading} onClick={() => setIntakeRefresh(n => n + 1)}><Icon name="refresh" size={16} />刷新</button>
            <button className="btn sm" onClick={() => nav('/plates')}>全部登记</button>
          </div>
          <p className="muted">业主已提交的付费新车及亲情车资料，不限是否收款；每 15 秒刷新。资料通过不代表停车授权已生效。</p>
          {intakeLoading && intakes === null ? <div role="status" className="muted">正在读取待审核车牌…</div> : null}
          {intakeError ? <div className="note2" role="alert" style={{ color: 'var(--dang)' }}>{intakeError}。请刷新重试；{intakes === null ? '尚不能确认待审数量。' : '下方保留上次读取结果，进入登记后以最新状态为准。'}</div> : null}
          {familyRows('office')}
          {(intakes ?? []).map(i => (
            <div className="pendRow" key={`intake-${i.id}`} style={{ flexWrap: 'wrap' }}>
              <div className="pi ic amber"><Icon name="car" /></div>
              <div className="pm" style={{ flex: '1 1 220px', minWidth: 0, overflowWrap: 'anywhere' }}>
                <b style={{ flexWrap: 'wrap' }}>{i.plate || '未填车牌'} <span className="tag warn">待审核资料</span></b>
                <div className="pending-next">下一步 · 核对申请资料，审核通过或退回补正</div>
                <RecentAction entry={i.log?.slice(-1)[0]} />
                <small>{i.kind === 'family' ? '亲情车' : '付费新车'} · 登记 #{i.id} · {i.houseLabel} · {i.contactName || i.ownerName || '未填车主'} · 提交 {formatBeijingDateTime(i.submittedAt || i.createdAt, 'MM-DD HH:mm')}{i.kind === 'paid' ? i.transaction ? ' · 已收款' : ' · 未收款' : ''}</small>
              </div>
              <button className="btn sm p" style={{ marginLeft: 'auto' }} aria-label={`${canReviewIntakes ? '查看并审核' : '查看'}登记 #${i.id}`} onClick={() => nav(`/plates?intakeId=${i.id}`)}>{canReviewIntakes ? '查看并审核' : '查看资料'}<Icon name="search" size={16} /></button>
            </div>
          ))}
          {!intakeLoading && !intakeError && intakes?.length === 0 && !familyGroup('office')?.total ? <p className="muted">暂无待审核的车牌资料</p> : null}
        </section>
      ) : null}
      </div>

      {!hasAny && !pickedTab ? (
        <div className="card" style={{ padding: '56px 20px', textAlign: 'center' }}>
          <Icon name="check" size={44} style={{ color: 'var(--ok)', marginBottom: 12 }} />
          <div className="muted" style={{ fontSize: 15 }}>当前可查看的范围内没有待处理事项</div>
        </div>
      ) : null}

      <div role="tabpanel" id="queue-manager" aria-labelledby="tab-manager" hidden={active!=='manager'}>
      {managerCount ? <section id="pending-manager" aria-label="待经理审核"><div className="secTitle"><Icon name="clock" size={18} style={{ color: 'var(--warn)' }} />待经理审核</div>{groups.review.map(row)}{familyRows('manager')}{plateRows('review')}</section> : null}
      </div>


      <div role="tabpanel" id="queue-running" aria-labelledby="tab-running" hidden={active!=='running'}>
      {plateReviews.some(r=>r.status==='approved') || groups.inFlight.length || familyGroup('opening')?.total ? <><div id="pending-running" className="secTitle"><Icon name="refresh" size={18} style={{ color: 'var(--acc)' }} />执行中</div>{Array.from(garageWait, ([label, count]) => <div key={label} className="pendRow">
        <div className="pm"><b>{label} · {count} 笔{registrationWait.has(label)?'业务':'续费'}等待设备确认</b>
          {garageChecks.has(label) ? <div className="garage-check" role="status">
            <Icon name="alert" size={20} />
            <div><strong>下载超时，请确认车库管理软件是否已开启</strong>
              <div>车辆有效期已写入停车库，相机同步尚未确认。请联系现场检查车库管理电脑是否断电或关机，打开停车管理软件并确认自动下载程序正在运行。若仍未恢复，再检查相机网络。</div>
              <div>恢复后 PMS 会自动复查，无需再次收款或续期。</div>
            </div>
          </div> : <div className="pending-next">车辆有效期已写入停车库，正在等待通道回执。</div>}
        </div>
      </div>)}{groups.inFlight.map(row)}{familyRows('opening')}{plateRows('approved')}</> : null}
      </div>
      <div role="tabpanel" id="queue-dry" aria-labelledby="tab-dry" hidden={active!=='dry'}>
      {groups.dry.length ? <><div id="pending-dry" className="secTitle"><Icon name="check" size={18} style={{ color: 'var(--warn)' }} />演练记录（未写入德立云）</div>{groups.dry.map(row)}</> : null}
      </div>

      <div role="tabpanel" id="queue-devices" aria-labelledby="tab-devices" hidden={active!=='devices'}>
      {badAgents.length || deliyunDown ? (
        <>
          <div id="pending-devices" className="secTitle"><Icon name="cpu" size={18} style={{ color: 'var(--dang)' }} />设备与现场助手</div>
          {badAgents.map((a) => (
            <div key={a.id} className="pendRow">
              <div className="pi ic red"><Icon name="cpu" /></div>
              <div className="pm"><b>{a.name} <span className="tag dang">{a.status === 'offline' ? '离线' : '降级'}</span></b>
                <div className="pending-next">下一步 · 检查现场助手服务和网络，确认心跳恢复</div><small>{a.kind} · 版本 {a.version} · 最后心跳 {a.lastSeenAt ? dayjs(a.lastSeenAt).fromNow() : '未知'}</small>
              </div>
              <button className="btn sm" onClick={() => nav('/devices')}><Icon name="cpu" size={16} />查看设备</button>
            </div>
          ))}
          {deliyunDown ? (
            <div className="pendRow">
              <div className="pi ic red"><Icon name="car" /></div>
              <div className="pm"><b>德立云停车 <span className="tag dang">未连接</span></b><div className="pending-next">下一步 · 核对停车云连接，恢复后查看执行回执</div><small className="why">{ready?.deliyun?.message || '云端停车接口断连，续期暂不能执行，恢复后自动重试'}</small></div>
              <button className="btn sm" onClick={() => nav('/devices')}><Icon name="cpu" size={16} />查看</button>
            </div>
          ) : null}
        </>
      ) : null}
      </div>

      {mode && active==='devices' ? (
        <div className="note2" style={{ marginBottom: 14, ...(mode === 'on' ? {} : { color: 'var(--warn)' }) }}>
          <Icon name={mode === 'on' ? 'check' : 'alert'} />德立云自动同步 · {MODE[mode]}
        </div>
      ) : null}


    </div>
  );
}
