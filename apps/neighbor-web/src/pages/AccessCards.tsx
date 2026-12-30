import CellDetail from '@/components/CellDetail';
import '@/styles/counter-fields.css';
import CardDesk from '@/components/access/CardDesk';
import { formatBeijingDateTime } from '@pms/shared-types';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { accessCardIssuance, address, request } from '@pms/api-client';
import type { AccessCardIssueBatch, AccessCardReadiness } from '@pms/api-client/src/endpoints/access-card-issuance';
import type { AddressCommunity } from '@pms/shared-types';
import { useSession } from '@/lib/auth';
import { can } from '@/lib/perm';
import { dayjs } from '@/lib/format';
import Icon from '@/components/Icon';
import { Loading, Sheet, toast } from '@/components/ui';
import HousePicker, { type PickedHouse } from '@/components/HousePicker';
import type { PickedAddress } from '@/components/HouseAddressPicker';
import { CardIssuanceProgress } from '@/components/cashier/CardIssuance';
import '@/styles/access-door.css';
import ToneIcon from '@/components/ToneIcon';
interface CardHistoryRow {
  id: number; personNo?: string | null; personName?: string | null; sequence: number; roomLabel: string; hidden?: boolean; status?: string | null;
  personCreatedAt?: string | null; icCardNo?: string | null; wgCardNo?: string | null;
  issuedAt?: string | null; lastSwipeAt?: string | null; lastDevice?: string | null;
  accessSystem?: 'iccard' | 'mjsystem' | null; homeBuildingNo?: string | null; communityId?: number | null;
  /** 已写入的二期门禁系统（后端 additive；有值=已添加）。 */
  appliedSystems?: string[] | null;
  /** 该行字段是否由现场助手完整回传；false/缺省时「空」代表该卡本来没有 .80 记录，不是助手没升级。 */
  fieldsIncomplete?: boolean;
}
interface CardHistoryResp { status: 'ready' | 'pending'; rows: CardHistoryRow[]; refreshedAt?: string; fieldsIncomplete?: boolean }
type CardRecent = {
  id: number; personNo?: string | null; personName?: string | null; sequence?: number; roomLabel: string; icCardNo?: string | null; wgCardNo?: string | null;
  issuedAt?: string | null; hidden?: boolean; status?: string | null;
  personCreatedAt?: string | null; lastSwipeAt?: string | null; lastDevice?: string | null;
  accessSystem?: 'iccard' | 'mjsystem' | null; homeBuildingNo?: string | null;
  appliedSystems?: string[] | null;
  communityId?: number | null; communityName?: string | null; lane?: string | null; buildingId?: number | null;
  buildingNo?: string | null; buildingText?: string | null; houseId?: number | null; roomNo?: string | null;
  roomKey?: string | null; projectPhase?: 'phase1' | 'phase2' | null;
  ownerName?: string | null; ownerPhone?: string | null; ownerId?: number | null; fieldsIncomplete?: boolean;
};
/**
 * /access-card-issuance/cards/recent 返回的是刷新状态对象，不是数组：
 * 首次请求可能是 status='pending' + 上次的旧行，后台刷新完成才变 ready。
 */
interface CardRecentResp {
  status: 'ready' | 'pending' | 'error';
  rows: CardRecent[];
  error?: string | null;
  refreshedAt?: string | null;
  fieldsIncomplete?: boolean;
  refreshing?: boolean;
  permissionStatus?: string;
  permissions?: unknown[];
}
const RECENT_POLL_MS = 1500;
const RECENT_POLL_MAX = 5;

interface CapabilityTag { key: string; ok: boolean; text: string; title: string }
function readinessCapabilityTags(readiness: AccessCardReadiness | null): CapabilityTag[] {
  const f = readiness?.features;
  if (!f) return [];
  const onlineIssuers = readiness.agents.filter(a => a.kind === 'issuer' && a.status === 'online');
  const hasReader = onlineIssuers.some(a => a.capabilities?.pcscReader);
  let cardText = '写卡工作站未接入';
  let cardHelp = '请在设备管理注册工作站，再在发卡电脑的现场助手中绑定 USB 发卡器。';
  if (f.cardWrite) {
    cardText = '写卡工作站已接入';
    cardHelp = '可选择已就绪的工作站发卡。';
  } else if (hasReader) {
    cardText = '读卡器已连接 · 发卡模板未就绪';
    cardHelp = '助手在线且已识别读卡器。请在这台电脑配置现场发卡模板。';
  } else if (onlineIssuers.length) {
    cardText = '助手在线 · 等待读卡器';
    cardHelp = '请核对所绑定电脑上的 ACR122U 是否已连接。';
  }
  const doorWritable = !!f.accessDbWrite && !!f.controllerUpload;
  const missing = [!f.accessDbWrite ? '.88 门禁库写入' : '', !f.controllerUpload ? '楼栋控制器下发' : ''].filter(Boolean).join('、');
  return [
    {
      key: 'cardWrite',
      ok: !!f.cardWrite,
      text: cardText,
      title: cardHelp,
    },
    {
      key: 'legacyDbWrite',
      ok: !!f.legacyDbWrite,
      text: f.legacyDbWrite ? '.80 捷顺库在线' : '.80 捷顺库未接入',
      title: f.legacyDbWrite ? '.80 捷顺旧库读写能力在线' : '.80 捷顺旧库助手未接入，旧库同步与捷顺发卡历史不可用',
    },
    {
      key: 'accessDbWrite',
      ok: doorWritable,
      text: doorWritable ? '.88 门禁网关在线' : (f.accessDbWrite || f.controllerUpload ? '.88 门禁网关部分可用' : '.88 门禁网关未接入'),
      title: doorWritable ? '.88 门禁库写入与楼栋控制器下发能力均在线' : `缺少能力：${missing}`,
    },
  ];
}

/** 从 roomKey/roomLabel 反推弄/楼/室，兼容旧助手只回传 roomLabel 的记录。 */
function recentRoomParts(row: CardRecent) {
  const raw = String(row.roomKey || row.roomLabel || '').replace(/已隐藏/g, '').trim();
  const parts = raw.split('/').map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 3) return { lane: parts[0], buildingNo: parts[1], roomNo: parts[2] };
  if (parts.length === 2) return { lane: null, buildingNo: parts[0], roomNo: parts[1] };
  return { lane: null, buildingNo: null, roomNo: null };
}

interface LatestTask {
  oldName?:string;newName?:string;
  id?: number | string;
  operation?: string | null;
  status?: string | null;
  requestedAt?: string | null;
  completedAt?: string | null;
  targetBuildings?: Array<{ buildingNo?: string | null; accessSystem?: string | null }> | null;
  controllerResults?: Array<Record<string, unknown>> | null;
  error?: string | null;
  acknowledgement?: string | null;
  databaseRecord?: string | null;
  groupName?: string | null;
}
interface PermissionBuildingDetail { buildingNo: string; granted?: boolean; source?: string | null }
interface CardDetail {
  operationHistory?:LatestTask[];
  id: number; appliedSystems?: string[]; grantedBuildings?: string[]; latestTasks?: LatestTask[];
  icCardNo?: string | null; wgCardNo?: string | null; roomLabel?: string | null; status?: string | null;
  communityId?: number | null; homeBuildingNo?: string | null; accessSystem?: 'iccard' | 'mjsystem' | null;
  permissionCheckedAt?: string | null; permissionSource?: string | null;
  grantedBuildingDetails?: PermissionBuildingDetail[] | null;
}
interface VerifyGrantState {
  busy: boolean; message?: string; error?: string; checkedAt?: string | null; grantedBuildings?: string[];
}

/** 发卡历史与最近 30 笔共用的行视图（8 列表格）；displayNo 为页面上显示的序号。 */
interface CardRecordView {
  id: number; personNo?: string | null; personName?: string | null; roomLabel: string; hidden?: boolean; status?: string | null;
  personCreatedAt?: string | null; icCardNo?: string | null; wgCardNo?: string | null;
  issuedAt?: string | null; lastSwipeAt?: string | null; lastDevice?: string | null;
  accessSystem?: 'iccard' | 'mjsystem' | null; homeBuildingNo?: string | null; communityId?: number | null;
  appliedSystems?: string[] | null;
  /** 行级优先；缺省时回退到接口级 fieldsIncomplete。 */
  fieldsIncomplete?: boolean;
  displayNo: number;
}
function cardRegistrationName(row: Pick<CardRecordView, 'personName' | 'roomLabel'>): string {
  return row.personName?.trim() || row.roomLabel?.trim() || '—';
}

/** 授权楼栋可选项：来自 grant-options（优先）或门禁控制器列表。 */
interface GrantOption { buildingNo: string; doorName?: string | null; accessSystem?: string | null }

const HISTORY_PAGE_SIZE = 10;
const RECENT_PAGE_SIZE = 10;
const UPGRADE_HINT = '需升级现场助手（.80）后由助手回传';
const PERSON_CREATED_HEADER_TITLE = '人事资料添加时间由现场助手回传；未回传字段时显示「需升级现场助手（.80）」，本期无记录显示 —';
const PERSON_CREATED_EMPTY_TITLE = '该卡在 .80 捷顺人事资料中没有添加时间记录';
type CardFieldKey = 'personCreatedAt';
const EMPTY_FIELD_TITLE: Record<CardFieldKey, string> = {
  personCreatedAt: PERSON_CREATED_EMPTY_TITLE,
};
/** 空字段提示：接口/行标记 fieldsIncomplete 才提示升级助手，否则说明是 .80 无记录并显示 —。 */
function cardFieldHint(field: CardFieldKey, incomplete: boolean) {
  if (incomplete) {
    return (
      <span className="ac-upgrade-hint" title={UPGRADE_HINT} data-empty-field={field} data-upgrade-hint="true">
        {'需升级现场助手（.80）'}
      </span>
    );
  }
  return <span className="ac-empty-dash muted" title={EMPTY_FIELD_TITLE[field]} data-empty-field={field}>—</span>;
}

/** 从房号（如 228/3/502、已隐藏228/3/502）解析楼栋号，用于默认勾选本楼栋。 */
function buildingNoFromRoomLabel(roomLabel?: string | null): string | null {
  const raw = String(roomLabel || '').replace(/已隐藏/g, '').trim();
  const parts = raw.split('/').map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 3) return parts[1];
  if (parts.length === 2) return parts[0];
  return null;
}

const fmtCardTime = (value?: string | null) => value && dayjs(value).isValid() ? formatBeijingDateTime(value, 'YYYY-MM-DD HH:mm') : '—';
const actionText = (value: unknown) => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
const cardActionResults = (raw: any): Array<{ name: string; ok: boolean; detail: string }> => {
  const source = raw?.systems ?? raw?.results ?? raw;
  const entries: Array<[string, any]> = Array.isArray(source)
    ? source.map((item: any) => [String(item?.system ?? item?.name ?? item?.key ?? 'system'), item])
    : source && typeof source === 'object' ? Object.entries(source) : [];
  return entries.map(([name, item]) => {
    const ok = item?.success === true || item?.ok === true || item?.status === 'succeeded' || item?.status === 'success' || item?.result === 'success';
    return { name, ok, detail: actionText(item?.message ?? item?.error ?? item?.reason ?? item?.detail ?? item?.result) || (ok ? '成功' : '失败') };
  });
};
interface GrantTask {
  id: number | string;
  operation?: string | null;
  status?: string | null;
  requestedAt?: string | null;
  completedAt?: string | null;
  targetBuildings?: Array<{ buildingNo?: string | null; accessSystem?: string | null }> | null;
  controllerResults?: Array<Record<string, unknown>> | null;
  error?: string | null;
  acknowledgement?: string | null;
  databaseRecord?: string | null;
  groupName?: string | null;
}

type GrantRow={buildingNo:string;ok:boolean;status:string;detail:string};
type Watch={ids:number[];numbers:string[];mode:'add'|'remove';initial:GrantRow[]};
const watchKey=(id:number)=>'pms:door-progress:'+id;
function savedWatch(id:number):Watch|null{
  try{return JSON.parse(sessionStorage.getItem(watchKey(id))||'null')}catch{return null}
}
function saveWatch(id:number,value:Watch|null){
  try{if(value)sessionStorage.setItem(watchKey(id),JSON.stringify(value));else sessionStorage.removeItem(watchKey(id))}catch{}
}
function failureReason(value:unknown){
  const text=typeof value==='string'?value.trim():'';
  if(/未收到控制器回包|控制器未响应|未收到设备回包/.test(text))return '控制器未响应';
  if(/控制器离线|设备离线|门禁控制板离线/.test(text))return '门禁控制板离线';
  if(/超时|timeout/i.test(text))return '设备响应超时';
  if(/网关离线/.test(text))return '门禁网关离线';
  if(!text||/CardNO=|ConsumerID=|SELECT |Exception|0x[0-9A-F]+|\d+\.\d+\.\d+\.\d+/i.test(text))return '未提供具体原因';
  return text.replace(/^\d+\s*号楼[：:]\s*/,'').split(/[；\n]/)[0].slice(0,70);
}
const normNo=(n:unknown)=>String(n||'').replace(/^0+(?=\d)/,'');
function outcome(task:LatestTask,no:string):GrantRow{
  const revoke=['controller_revoke','revoke_boards'].includes(task.operation||'');
  const expected=revoke?'controller_removed':'controller_uploaded';
  const matches=(task.controllerResults||[]).filter(r=>normNo(r.buildingNo)===normNo(no));
  const failed=matches.find(r=>/fail|offline|error|timeout/.test(String(r.status)));
  const pending=task.status==='pending'||task.status==='running'||task.status==='sent';
  const ok=!pending && !!matches.length && matches.every(r=>r.status===expected);
  if(ok)return {buildingNo:no,ok,status:'成功',detail:''};
  if(failed||(!pending&&['failed','cancelled'].includes(task.status||'')))
    return {buildingNo:no,ok:false,status:'失败',detail:failed?.deviceOffline===true?'门禁控制板离线':failureReason(failed?.error||failed?.reason||task.error)};
  return {buildingNo:no,ok:false,status:task.status==='pending'?'等待网关接收':pending?'等待设备确认':'未确认',detail:''};
}
function taskLogRows(tasks:LatestTask[]){
  const rows:Array<GrantRow&{time:string;sortAt:number;operation:string}>=[];
  for(const task of tasks){
    const at=task.completedAt||task.requestedAt;
    const time=at&&dayjs(at).isValid()?formatBeijingDateTime(at,'YYYY-MM-DD HH:mm:ss'):'时间未知';
    const sortAt=at?new Date(at).getTime():0;
    const op=task.operation||'';
    const operation=({access_database_only:'添加二期门禁系统',apply_mdb:'添加二期门禁系统',room_change:'修改房号',
      room_sync:'同步二期房号',controller_upload:'授权',grant_boards:'授权',controller_revoke:'撤销授权',revoke_boards:'撤销授权'} as Record<string,string>)[op];
    if(!operation)continue;
    if(['授权','撤销授权'].includes(operation)){
      const numbers=new Set([...(task.targetBuildings||[]),...(task.controllerResults||[])].map(r=>normNo(r.buildingNo)).filter(Boolean));
      if(!numbers.size)numbers.add('');
      for(const no of numbers)rows.push({time,sortAt,operation,...outcome(task,no)});
    }else{
      const ok=task.status==='completed'||task.status==='succeeded';
      const failed=task.status==='failed'||task.status==='cancelled';
      rows.push({time,sortAt,operation,buildingNo:op==='room_change'?task.oldName+' → '+task.newName:'',
        ok,status:ok?'成功':failed?'失败':'处理中',detail:failed?failureReason(task.error||task.controllerResults?.find(r=>r.error)?.error):''});
    }
  }
  return rows.sort((a,b)=>b.sortAt-a.sortAt);
}
function CardLog({detail}:{detail:CardDetail}){
  const logs=taskLogRows([...(detail.operationHistory||[]),...(detail.latestTasks||[])]);
  const [limit,change]=useState(10);
  const [page,jump]=useState(0);
  const current=Math.min(page,Math.max(0,Math.ceil(logs.length/limit)-1));
  return <div className="ac-log-list" data-testid="task-log">
    <b>操作日志</b>
    {logs.slice(current*limit,(current+1)*limit).map((log,i)=><div key={i} data-testid="task-log-line"
      className={'ac-log-line '+(log.ok?'ok':log.status==='失败'?'dang':'warn')}>
      <time className="ac-log-time">{log.time}</time>
      <span>{log.operation}{log.buildingNo?' '+log.buildingNo+(log.operation==='修改房号'?'':' 号楼'):''}</span>
      <strong className="ac-log-status">{log.status}</strong>
      {log.detail&&<span>{log.detail}</span>}
    </div>)}
    {!logs.length&&<span className="muted">暂无操作记录</span>}
    {logs.length>10&&<div style={{display:'flex',flexWrap:'wrap',gap:8}}>
      <select aria-label="每页日志条数" value={limit} onChange={e=>{change(+e.target.value);jump(0)}}>
        {[10,50,100].map(n=><option key={n} value={n}>{n} 条/页</option>)}</select>
      <button className="btn sm" disabled={!current} onClick={()=>jump(current-1)}>上一页</button>
      <span>{current+1} / {Math.ceil(logs.length/limit)}</span>
      <button className="btn sm" disabled={(current+1)*limit>=logs.length} onClick={()=>jump(current+1)}>下一页</button>
    </div>}
  </div>
}

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
function Pager({ page, pageCount, total, onChange, testId }: {
  page: number; pageCount: number; total: number; onChange: (page: number) => void; testId?: string;
}) {
  if (pageCount <= 1) return null;
  return (
    <div className="ac-pager" data-testid={testId}>
      <span className="muted">共 {total} 条 · 第 {page + 1}/{pageCount} 页</span>
      <button type="button" className="btn sm" disabled={page <= 0} onClick={() => onChange(page - 1)}>上一页</button>
      {Array.from({ length: pageCount }, (_, index) => index).map((index) => (
        <button type="button" key={index} className={`btn sm${index === page ? ' p' : ''}`} aria-current={index === page ? 'page' : undefined} onClick={() => onChange(index)}>{index + 1}</button>
      ))}
      <button type="button" className="btn sm" disabled={page >= pageCount - 1} onClick={() => onChange(page + 1)}>下一页</button>
    </div>
  );
}

/** 发卡历史 / 最近 30 笔共用 8 列表格；空字段按 fieldsIncomplete 提示升级或显示 —，操作行内反馈。 */
export function CardRecordsTable({
  rows, canEdit, detailErrors, cardDetails, applyBusyIds, applyState, verifyState, expandedId, onToggle, onApply, onGrant, onMove, onVerify,
}: {
  rows: CardRecordView[];
  detailErrors?: Record<number,string>;
  canEdit: boolean;
  cardDetails: Record<number, CardDetail>;
  applyBusyIds: Record<number, boolean>;
  applyState: Record<number, { ok: boolean; error?: string; pendingIds?: number[] }>;
  verifyState: Record<number, VerifyGrantState>;
  expandedId: number | null;
  onToggle: (row: CardRecordView) => void;
  onApply: (row: CardRecordView) => void;
  onMove?: (row: CardRecordView) => void;
  onGrant: (row: CardRecordView) => void;
  onVerify: (cardId: number) => void;
}) {
  return (
    <div className="t-scroll">
      <table className="t ac-history-table">
        <thead>
          <tr>
            <th>序号</th>
            <th>编号</th>
            <th>房号</th>
            <th title={PERSON_CREATED_HEADER_TITLE}>人事资料添加时间</th>
            <th>IC卡号</th>
            <th>WG卡号</th>
            <th>发卡时间</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const detail = cardDetails[row.id];
            const incomplete = row.fieldsIncomplete === true;
            const room = cardRegistrationName(row);
            const systems = detail?.appliedSystems ?? row.appliedSystems ?? [];
            const local = applyState[row.id];
            const applied = local ? local.ok : (row.accessSystem ? systems.includes(row.accessSystem) : systems.length > 0);
            const appliedError = local?.error;
            const busy = !!applyBusyIds[row.id];
            return (
              <Fragment key={row.id}>
                <tr tabIndex={0} aria-expanded={expandedId === row.id}
                  onKeyDown={event => { if (event.target === event.currentTarget && ['Enter',' '].includes(event.key)) { event.preventDefault(); onToggle(row); } }}
                  className="ac-clickable-row" data-card-id={row.id} data-expanded={expandedId === row.id ? 'true' : 'false'} onClick={() => onToggle(row)}>
                  <td className="nw muted">{row.displayNo}<span className="ac-expand-arrow" aria-hidden="true">{expandedId === row.id ? '▾' : '▸'}</span></td>
                  <td className="nw">{row.personNo || '—'}</td>
                  <td className="nw"><b>{room}</b></td>
                  <td className="nw">{row.personCreatedAt ? fmtCardTime(row.personCreatedAt) : cardFieldHint('personCreatedAt', incomplete)}</td>
                  <td className="nw">{row.icCardNo || '—'}</td>
                  <td className="nw">{row.wgCardNo || '—'}</td>
                  <td className="nw">{fmtCardTime(row.issuedAt)}</td>
                  <td className="nw ac-actions">
                    {canEdit ? <>
                      {applied ? (
                        <button type="button" className="btn sm ac-applied-btn" data-testid="apply-btn" data-applied="true" disabled onClick={(event) => event.stopPropagation()}>
                          <Icon name="check" size={14} />已添加二期门禁系统
                        </button>
                      ) : (
                        <button type="button" className="btn sm ac-apply-btn" data-testid="apply-btn" data-applied="false" disabled={busy} onClick={(event) => { event.stopPropagation(); onApply(row); }}>
                          {busy ? '等待写入回执…' : local?.pendingIds?.length ? '查询写入结果' : appliedError ? '重新添加' : '添加到二期门禁系统'}
                        </button>
                      )}
                      <button className="btn sm ac-grant-btn" onClick={(event) => { event.stopPropagation(); onGrant(row); }}>授权楼栋</button>
                      {onMove && row.icCardNo && row.personName && !row.hidden && <button type="button" className="btn sm"
                        onClick={event=>{event.stopPropagation();onMove(row)}}>修改房号</button>}
                      {appliedError ? <small className="ac-apply-error" ><CellDetail text={appliedError} title="门禁写入回执"/></small> : null}
                    </> : '—'}
                  </td>
                </tr>
                {expandedId === row.id ? (
                  <tr className="ac-detail-row">
                    <td colSpan={8}>
                      {detail ? (
                      <div className="ac-card-detail">
                        <CardLog detail={detail}/>
                        <div data-testid="permission-block" className="ac-permission-head">
                          <button type="button" className="btn sm" data-testid="verify-grant-btn" disabled={!canEdit||verifyState[row.id]?.busy}
                            onClick={e=>{e.stopPropagation();onVerify(row.id)}}>{verifyState[row.id]?.busy?'核验中…':'重新核验权限'}</button>
                          {verifyState[row.id]?.grantedBuildings&&<span className={'ac-permission-result '+(verifyState[row.id]!.grantedBuildings!.length?'ok':'dang')}>
                            {verifyState[row.id]!.grantedBuildings!.length?'门禁系统登记楼栋：'+verifyState[row.id]!.grantedBuildings!.join('、'):'未查到登记楼栋'}</span>}
                          {verifyState[row.id]?.error&&<span role="alert">{failureReason(verifyState[row.id]?.error)}</span>}
                        </div>
                      </div>
                      ) : detailErrors?.[row.id] ? <div role="alert">{detailErrors[row.id]}
                        <button className="btn sm" onClick={() => onToggle(row)}>收起后重新查询</button>
                      </div> : <div className="muted" data-testid="card-detail-loading">读取详情…</div>}
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 门禁管理：实卡查询、注销与按户历史。保留原发卡批次的进度入口。
 * 发卡走 /access-card-issuance/batches：建批次 → 装读卡器的工作站逐张写卡 →
 * 下发楼栋控制器 / 写旧物业库；页面轮询批次进度，允许单张重试下发。
 */
type HistoryHouse = Pick<PickedHouse, 'communityId' | 'communityName' | 'lane' | 'buildingNo' | 'roomNo' | 'houseId'>;

export default function AccessCards() {
  return <CardWorkspace />;
}

export function HouseholdCardHistory({ house }: { house: HistoryHouse }) {
  return <CardWorkspace key={house.houseId} historyHouse={house} />;
}

type ShopCardList = {
  cards: { cardNo: string; status: string }[];
  candidates: { id: number; cardNo: string; label: string }[];
};

function ShopCardBindings({ shopId, label, canEdit, snapshotAt, onRefresh }: {
  shopId: number; label: string; canEdit: boolean; snapshotAt?: string | null; onRefresh: () => void;
}) {
  const url = `/access-card-issuance/shops/${shopId}/cards`;
  const [list, setList] = useState<ShopCardList | null>(null);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    request<ShopCardList>({ url }).then(result => {
      if (active) { setList(result); setError(''); }
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : '商铺门禁卡读取失败');
    });
    return () => { active = false; };
  }, [url, snapshotAt, revision]);
  async function bind() {
    if (!selected || saving) return;
    setSaving(true); setError('');
    try {
      await request({ url: `${url}/${selected}`, method: 'POST' });
      setSelected('');
      setRevision(value => value + 1);
      toast('门禁卡已关联');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '关联失败');
    } finally {
      setSaving(false);
    }
  }
  return <section className="card" style={{ padding: 16 }}>
    <div className="panelHd"><b>商铺门禁卡</b><span className="muted">{label}</span></div>
    {list ? list.cards.length
      ? <ul>{list.cards.map(card => <li key={card.cardNo}>{card.cardNo} · {card.status === 'active' ? '在用' : '已停用'}</li>)}</ul>
      : <p className="muted">尚未关联门禁卡</p>
      : !error ? <Loading /> : null}
    {canEdit && list && <div style={{ display: 'flex', alignItems: 'end', flexWrap: 'wrap', gap: 8 }}>
      <label className="pms-inline-field">已发门禁卡
        <select className="in" value={selected} disabled={saving}
          onChange={event => { setSelected(event.target.value); setError(''); }}>
          <option value="">{list.candidates.length ? '请选择已发门禁卡' : '暂无可关联的卡'}</option>
          {list.candidates.map(card => <option key={card.id} value={card.id}>{card.cardNo} · {card.label}</option>)}
        </select>
      </label>
      <button type="button" className="btn p" disabled={saving || !list.candidates.some(card => String(card.id) === selected)} onClick={() => void bind()}>
        {saving ? '关联中…' : '关联门禁卡'}
      </button>
      <button type="button" className="btn" disabled={saving} onClick={() => {
        setRevision(value => value + 1); onRefresh();
      }}>刷新发卡记录</button>
    </div>}
    {error && <p role="alert" className="muted">{error} <button type="button" className="btn" onClick={() => setRevision(value => value + 1)}>重查</button></p>}
  </section>;
}

function CardWorkspace({ historyHouse }: { historyHouse?: HistoryHouse }) {
  const session = useSession();
  const canEdit = can('business', 'edit');
  const [tree, setTree] = useState<AddressCommunity[]>([]);
  const [selection, setPicked] = useState<PickedHouse | null>(null);
  const picked = historyHouse ?? selection;
  const [history, setHistory] = useState<CardHistoryResp | null>(null);
  const [err, setErr] = useState('');
  const [batch, setBatch] = useState<AccessCardIssueBatch | null>(null);
  const batchId = new URLSearchParams(window.location.search).get('batchId');
  useEffect(() => {
    if (historyHouse || !batchId || !/^\d+$/.test(batchId)) return;
    let active = true;
    (async () => {
      const original = await accessCardIssuance.batch(Number(batchId));
      const { house } = await accessCardIssuance.houseContext(original.houseId);
      if (!active) return;
      setPicked({ ...house, houseId: house.id, buildingText: house.buildingNo, text: house.displayAddress,
        shortText: house.displayAddress, ownerName: null, ownerPhone: null, ownerId: null });
      setBatch(original);
    })().catch(e => { if (active) setErr(e.message || '原发卡批次读取失败，请刷新'); });
    return () => { active = false; };
  }, [batchId, historyHouse]);
  const [historyError, setHistoryError] = useState('');
  const [historyRetrying, setHistoryRetrying] = useState(false);
  const [historyRetry, setHistoryRetry] = useState(0);
  const [recent, setRecent] = useState<CardRecentResp | null>(null);
  const [recentError, setRecentError] = useState('');
  const [recentRetry, setRecentRetry] = useState(0);
  const [grantCard, setGrantCard] = useState<CardHistoryRow | null>(null);
  const [grantMode, setGrantMode] = useState<'add' | 'remove'>('add');
  const [grantSearch, setGrantSearch] = useState('');
  const [grantSelected, setGrantSelected] = useState<string[]>([]);
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantResults, setGrantResults] = useState<Array<{ buildingNo: string; status: string; ok: boolean; detail: string }> | null>(null);
  const [cardDetails, setCardDetails] = useState<Record<number, CardDetail>>({});
  // 新增状态一律追加在末尾：现有 VM harness 用例按 useState 下标固定注入状态，不能插到中间。
  const [readiness, setReadiness] = useState<AccessCardReadiness | null>(null);
  const [readinessError, setReadinessError] = useState('');
  const [readinessRetry, setReadinessRetry] = useState(0);
  // 最近做卡自动轮询用尽后置 true：仍 pending 时页面给一个「重试」入口，不能无声卡住。
  const [recentStalled, setRecentStalled] = useState(false);
  // 新增状态一律追加在末尾：现有 VM harness 用例按 useState 下标固定注入状态，不能插到中间。
  const [historyPage, setHistoryPage] = useState(0);
  const [recentPage, setRecentPage] = useState(0);
  const [applyBusyIds, setApplyBusyIds] = useState<Record<number, boolean>>({});
  const [applyState, setApplyState] = useState<Record<number, { ok: boolean; error?: string; pendingIds?: number[] }>>({});
  const [grantOptions, setGrantOptions] = useState<GrantOption[]>([]);
  const [grantOptionsLoading, setGrantOptionsLoading] = useState(false);
  const [grantOptionsError, setGrantOptionsError] = useState('');
  const [grantHomeBuilding, setGrantHomeBuilding] = useState<string | null>(null);
  const [grantPolling, setGrantPolling] = useState(false);
  const [grantFailed, setGrantFailed] = useState(false);
  const [grantError, setGrantError] = useState('');
  const [verifyState, setVerifyState] = useState<Record<number, VerifyGrantState>>({});
  const [expandedCardId, setExpandedCardId] = useState<number | null>(null);
  const [recentOpen, setRecentOpen] = useState<boolean>(() => {
    try { return localStorage.getItem('access.recent.open') === '1'; } catch { return false; }
  });
  const [pickedShop, setPickedShop] = useState<PickedAddress | null>(null);
  const [detailErrors, setDetailErrors] = useState<Record<number,string>>({});
  const toggleRecent = () => setRecentOpen((open) => {
    const next = !open;
    try { localStorage.setItem('access.recent.open', next ? '1' : '0'); } catch { /* 忽略存储失败 */ }
    return next;
  });

  useEffect(() => { if (!historyHouse) address.tree().then(setTree).catch(() => setTree([])); }, [historyHouse]);
  useEffect(() => {
    let cancelled = false;
    setReadinessError('');
    accessCardIssuance.readiness()
      .then((r) => {
        if (cancelled) return;
        setReadiness(r ?? null);
        setReadinessError('');
      })
      .catch((e) => {
        if (cancelled) return;
        setReadiness(null);
        setReadinessError(e instanceof Error && e.message ? e.message : '门禁能力状态读取失败');
      });
    return () => { cancelled = true; };
  }, [readinessRetry]);

  const communities = useMemo(() => {
    const list = tree.filter((c) => !c.isGroup);
    const a = session.access;
    if (!a || a.scopeAll) return list;
    const ids = new Set(a.communityIds ?? []);
    return list.filter((c) => ids.has(c.id));
  }, [tree, session.access]);

  const historyKey = JSON.stringify([picked?.communityId, picked?.lane, picked?.buildingNo, picked?.roomNo]);
  useEffect(() => {
    setErr('');
    if (!picked?.houseId) { setHistory(null); setBatch(null); setHistoryError(''); setHistoryRetrying(false); return undefined; }
    let cancelled = false;
    let attempts = 0;
    let retryTimer = 0;
    setHistory(null); setHistoryError(''); setHistoryRetrying(false);
    const addressText = [picked.lane, picked.buildingNo, picked.roomNo].filter(Boolean).join('/');
    const runHistory = async () => {
      try {
        const res = await request<CardHistoryResp>({ url: '/access-card-issuance/cards/history', query: { communityId: picked.communityId, address: addressText } });
        if (cancelled) return;
        if (res?.status === 'pending' && attempts < 3) {
          attempts += 1;
          setHistoryRetrying(true);
          retryTimer = window.setTimeout(() => void runHistory(), 3000);
          return;
        }
        setHistory(res);
        setHistoryRetrying(false);
      } catch (e) {
        if (cancelled) return;
        setHistoryError(e instanceof Error && e.message ? e.message : '发卡历史读取失败');
        setHistoryRetrying(false);
      }
    };
    void runHistory();
    return () => { cancelled = true; if (retryTimer) window.clearTimeout(retryTimer); };
  }, [historyKey, historyRetry, picked]);

  useEffect(() => {
    if (historyHouse || (!recentOpen && !pickedShop)) return undefined;
    let cancelled = false;
    let retryTimer = 0;
    let attempts = 0;
    setRecent(null); setRecentError(''); setRecentStalled(false);
    const run = async () => {
      try {
        const res = await request<CardRecentResp | CardRecent[]>({ url: '/access-card-issuance/cards/recent', query: { limit: 30 } });
        if (cancelled) return;
        // 旧后端可能直接返回数组；新后端返回 {status, rows, ...}，pending 时要轮询等助手回传。
        if (!res || Array.isArray(res) || typeof res !== 'object') {
          setRecent({ status: 'ready', rows: Array.isArray(res) ? res : [] });
          setRecentStalled(false);
          return;
        }
        setRecent(res);
        if (res.status === 'pending') {
          // 最多自动重试 5 次（1.5s/次）；用尽仍 pending 时保留旧行并露出「重试」，避免页面无声卡住。
          if (attempts < RECENT_POLL_MAX) {
            attempts += 1;
            retryTimer = window.setTimeout(() => void run(), RECENT_POLL_MS);
          } else {
            setRecentStalled(true);
          }
        } else {
          setRecentStalled(false);
        }
      } catch (e) {
        if (!cancelled) setRecentError(e instanceof Error && e.message ? e.message : '最近做卡记录读取失败');
      }
    };
    void run();
    return () => { cancelled = true; if (retryTimer) window.clearTimeout(retryTimer); };
  }, [recentRetry, recentOpen, historyHouse, pickedShop]);

  const refreshCardDetail = useCallback(async (cardId: number) => {
    const detail = await request<CardDetail>({ url: '/access-card-issuance/cards/' + cardId });
    setCardDetails((prev) => ({ ...prev, [cardId]: detail }));
    return detail;
  }, []);

  /** 默认折叠：点行展开日志；首次展开才拉详情，操作按钮已 stopPropagation 不触发展开。 */
  const toggleCardDetail = (row: CardRecordView) => {
    if (expandedCardId === row.id) { setExpandedCardId(null); return; }
    setExpandedCardId(row.id);
    if (!cardDetails[row.id]) {
      setDetailErrors(prev => ({ ...prev, [row.id]: '' }));
      void refreshCardDetail(row.id).catch(error => setDetailErrors(prev => ({
        ...prev, [row.id]: error instanceof Error ? error.message : '操作记录读取失败，请重试',
      })));
    }
  };

  /** 添加到二期门禁系统：不弹二次确认，直接 POST；成功后行内显示绿色状态，失败行内提示。 */
  const applyCardToAccess = async (card: CardRecordView) => {
    if (!canEdit || applyBusyIds[card.id]) return;
    setApplyBusyIds((prev) => ({ ...prev, [card.id]: true }));
    try {
      // 后端默认按该卡所属系统写入；行上带 accessSystem 时显式传，兼容旧后端。
      const data = card.accessSystem ? { systems: [card.accessSystem] } : {};
      let ids = applyState[card.id]?.pendingIds;
      if (!ids?.length) {
        const receipt = await request<{taskIds: number[]; results: Array<{status: string; error?: string}>}>({
          method: 'POST', url: `/access-card-issuance/cards/${card.id}/apply-mdb`, data,
        });
        const failure = receipt.results?.find(item => item.status === 'failed');
        if (failure || !receipt.taskIds?.length) throw new Error(failure?.error || '未取得写入任务编号');
        ids = receipt.taskIds;
      }
      setApplyState(prev => ({ ...prev, [card.id]: { ok: false, pendingIds: ids } }));
      const tasks = await pollGrantTasks(ids);
      if (tasks === 'timeout') throw new Error('尚未收到写入回执');
      const failed = tasks.find(task => task.status !== 'completed');
      if (failed) {
        setApplyState(prev => ({ ...prev, [card.id]: { ok: false, error: failed.error || '写入未完成' } }));
        await refreshCardDetail(card.id);
        return;
      }
      setApplyState((prev) => ({ ...prev, [card.id]: { ok: true } }));
      await refreshCardDetail(card.id).catch(() => undefined);
      toast('已添加到二期门禁系统');
    } catch (e) {
      setApplyState((prev) => ({ ...prev, [card.id]: { ...prev[card.id], ok: false, error: e instanceof Error && e.message ? e.message : '添加失败' } }));
    } finally {
      setApplyBusyIds((prev) => ({ ...prev, [card.id]: false }));
    }
  };

  const grantToken=useRef(0);
  const [elapsed,setElapsed]=useState(0);
  const [watching,setWatching]=useState(false);
  const [uncertain,setUncertain]=useState(false);
  const closeGrant=()=>{
    grantToken.current++;setGrantCard(null);setGrantBusy(false);setGrantPolling(false);
  };
  useEffect(()=>()=>{grantToken.current++},[]);
  const openGrant = async (card: CardRecordView) => {
    const token=++grantToken.current;
    const watch=savedWatch(card.id);
    setUncertain(false);setWatching(!!watch);setGrantBusy(false);
    setGrantCard({ ...card } as unknown as CardHistoryRow);
    setGrantMode('add'); setGrantSearch(''); setGrantSelected([]); setGrantResults(null);
    setGrantOptions([]); setGrantOptionsLoading(true); setGrantOptionsError('');
    setGrantPolling(false); setGrantFailed(false); setGrantError('');
    if(watch){
      setGrantMode(watch.mode);setGrantSelected(watch.numbers);setGrantResults(watch.initial);
      setGrantError('上次操作未确认，请查询进度。');setGrantOptionsLoading(false);
      return;
    }
    const parsedHome = buildingNoFromRoomLabel(card.roomLabel);
    setGrantHomeBuilding(card.homeBuildingNo || parsedHome);
    let detail: CardDetail | null = null;
    try { detail = await refreshCardDetail(card.id); } catch { /* 详情失败不影响授权面板 */ }
    if(token!==grantToken.current)return;
    const communityId = card.communityId ?? detail?.communityId ?? null;
    try {
      // 优先用后端 grant-options：已按该小区二期联网门禁收敛，并给出本房所在楼栋。
      const res = await request<{ homeBuildingNo?: string | null; options?: GrantOption[] }>({
        url: `/access-card-issuance/cards/${card.id}/grant-options`,
      });
      const options = Array.isArray(res?.options) ? res.options : [];
      const home = res?.homeBuildingNo || card.homeBuildingNo || parsedHome;
      if(token!==grantToken.current)return;
      setGrantOptions(options);
      setGrantHomeBuilding(home);
      setGrantSelected(home && options.some((item) => item.buildingNo === home) ? [home] : []);
    } catch {
      // 回退：设备管理同源的控制器列表，按 buildingNo 去重。
      if (communityId == null) {
        setGrantOptionsError('缺少小区信息，无法读取二期联网门禁门栋');
      } else {
        try {
          const ctl = await request<{ controllers?: Array<{ buildingNo?: string; doorName?: string; accessSystem?: string }> }>({
            url: '/access-card-issuance/door/controllers', query: { communityId },
          });
          const map = new Map<string, GrantOption>();
          for (const item of ctl?.controllers ?? []) {
            if (!item.buildingNo || map.has(item.buildingNo)) continue;
            map.set(item.buildingNo, { buildingNo: item.buildingNo, doorName: item.doorName ?? null, accessSystem: item.accessSystem ?? null });
          }
          const options = [...map.values()].sort((a, b) => a.buildingNo.localeCompare(b.buildingNo, 'zh-CN', { numeric: true }));
          const home = card.homeBuildingNo || parsedHome;
          if(token!==grantToken.current)return;
      setGrantOptions(options);
          setGrantHomeBuilding(home);
          setGrantSelected(home && options.some((item) => item.buildingNo === home) ? [home] : []);
        } catch (e) {
          setGrantOptionsError(e instanceof Error && e.message ? e.message : '读取二期联网门禁门栋失败');
        }
      }
    } finally {
      if(token===grantToken.current){
        setGrantOptionsLoading(false);
      }
    }
  };

  /** 轮询任务到 completed/failed，最长 90 秒；返回最终任务或超时。 */
  const pollGrantTasks = async (taskIds: number[]) => {
    const deadline = Date.now() + 90000;
    let latest: GrantTask[] = [];
    while (Date.now() < deadline) {
      latest = await Promise.all(taskIds.map((taskId) => request<GrantTask>({
        url: '/access-card-issuance/history-authorizations/' + taskId,
      })));
      if (latest.every((task) => task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled')) return latest;
      await sleep(1800);
    }
    return 'timeout' as const;
  };

  const submitGrant=async()=>{
    if(!grantCard||grantBusy)return;
    const id=grantCard.id;
    const token=++grantToken.current;
    const start=Date.now(),deadline=start+15000;
    const active=()=>token===grantToken.current;
    const numbers=grantFailed?grantResults?.filter(r=>r.status==='失败').map(r=>r.buildingNo)||[]:grantSelected;
    let watch=savedWatch(id);
    if(!numbers.length&&!watch)return;
    setGrantBusy(true);setGrantFailed(false);setGrantError('');setElapsed(0);
    setGrantResults(watch?.initial??numbers.map(buildingNo=>({buildingNo,status:'正在提交',ok:false,detail:''})));
    const timer=window.setInterval(()=>{if(active())setElapsed(Math.min(15,Math.floor((Date.now()-start)/1000)))},250);
    try{
      if(!watch){
        saveWatch(id,{ids:[],numbers,mode:grantMode,initial:numbers.map(buildingNo=>({buildingNo,status:'正在提交',ok:false,detail:''}))});
        const raw=await request<{taskIds?:number[];results?:{buildingNo:string;status:string;error?:string;taskId?:number}[]}>({
          method:'POST',url:'/access-card-issuance/cards/'+id+'/grant-boards',
          data:{buildingNos:numbers,mode:grantMode},timeout:10000,
        });
        const ids=Array.from(new Set([...(raw.taskIds||[]),...(raw.results||[]).map(r=>Number(r.taskId))].filter(n=>Number.isSafeInteger(n)&&n>0)));
        const initial=numbers.map(buildingNo=>{
          const r=raw.results?.find(x=>normNo(x.buildingNo)===normNo(buildingNo));
          const failed=r&&['failed','offline','error'].includes(r.status);
          return {buildingNo,ok:false,status:failed?'失败':'等待网关接收',detail:failed?failureReason(r?.error||(r?.status==='offline'?'门禁网关离线':'')):''};
        });
        watch={ids,numbers,initial,mode:grantMode};
        if(!ids.length&&initial.every(r=>r.status==='失败')){
          saveWatch(id,null);
          if(active()){setGrantResults(initial);setGrantFailed(true);setGrantError('未能提交，请查看下方原因。')}
          return;
        }
        saveWatch(id,watch);
      }
      if(!active())return;
      setWatching(true);setGrantResults(watch.initial);setGrantPolling(true);
      if(!watch.ids.length){setGrantError('未取得任务编号，请关闭后查看操作日志，勿重复提交。');return}
      while(active()&&Date.now()<deadline){
        const tasks=await Promise.all(watch.ids.map(taskId=>request<GrantTask>({
          url:'/access-card-issuance/history-authorizations/'+taskId,timeout:Math.min(4500,Math.max(1,deadline-Date.now())),
        })));
        if(!active())return;
        const rows=watch.initial.map(initial=>{
          if(initial.status==='失败')return initial;
          const match=tasks.filter(t=>[...(t.targetBuildings||[]),...(t.controllerResults||[])].some(r=>normNo(r.buildingNo)===normNo(initial.buildingNo)));
          if(!match.length)return {...initial,status:'未确认'};
          const results=match.map(t=>outcome({...t,operation:watch!.mode==='remove'?'controller_revoke':'controller_upload'},initial.buildingNo));
          return results.find(r=>r.status==='失败')||results.find(r=>!r.ok)||results[0];
        });
        setGrantResults(rows);
        watch.initial=rows.map((r,i)=>r.ok?r:watch!.initial[i]);
        saveWatch(id,watch);
        const done=tasks.every(t=>['completed','cancelled','failed'].includes(t.status||''));
        if(done){
          void refreshCardDetail(id).catch(()=>{});
          if(rows.some(r=>!r.ok&&r.status!=='失败')){
            setGrantError('未收到对应楼栋的设备确认，请查进度，勿重复提交。');return;
          }
          saveWatch(id,null);setWatching(false);
          const failures=rows.filter(r=>!r.ok);
          if(failures.length){
            setGrantFailed(true);setGrantSelected(failures.map(r=>r.buildingNo));
            setGrantError((rows.length>1?'成功 '+(rows.length-failures.length)+' 栋，失败 '+failures.length+' 栋。':'')+
              (failures.some(r=>r.detail==='门禁控制板离线')?'请检查门禁控制板电源和网络，恢复后重试。':'请核对失败原因后重试。'));
          }else{
            toast((watch.mode==='remove'?'撤销成功':'授权成功')+'：'+rows.map(r=>r.buildingNo).join('、')+' 号楼');
            setGrantCard(null);setGrantResults(null);
          }
          return;
        }
        await sleep(Math.min(1000,Math.max(0,deadline-Date.now())));
      }
      if(active())setGrantError('已等待 15 秒，设备尚未确认。可关闭窗口，稍后查询原任务。');
    }catch(e){
      if(!active())return;
      setGrantError(watch?'未收到授权结果，请查询原任务。':'提交结果未确认，请先查看操作日志，勿重复提交。');
      if(!watch){
        saveWatch(id,null);setUncertain(true);
        setGrantResults(numbers.map(buildingNo=>({buildingNo,ok:false,status:'未确认',detail:''})));
      }
    }finally{
      window.clearInterval(timer);
      if(active()){setGrantBusy(false);setGrantPolling(false)}
    }
  };

  const verifyGrant = async (cardId: number) => {
    setVerifyState((prev) => ({ ...prev, [cardId]: { busy: true } }));
    try {
      const raw = await request<{ checkedAt?: string | null; grantedBuildings?: Array<string | { buildingNo: string; granted?: boolean }>; message?: string | null }>({
        method: 'POST', url: `/access-card-issuance/cards/${cardId}/verify-grant`,
      });
      const granted = Array.isArray(raw?.grantedBuildings) ? Array.from(new Set(raw.grantedBuildings.map(item => typeof item === 'string' ? item : item.granted !== false ? item.buildingNo : '').filter(Boolean))) : [];
      setVerifyState((prev) => ({
        ...prev,
        [cardId]: {
          busy: false,
          checkedAt: raw?.checkedAt ?? null,
          grantedBuildings: granted,
          message: raw?.message || `核验完成：已读回 ${granted.length} 栋权限`,
          error: '',
        },
      }));
      await refreshCardDetail(cardId);
    } catch (e) {
      setVerifyState((prev) => ({
        ...prev,
        [cardId]: { busy: false, error: e instanceof Error && e.message ? e.message : '权限核验失败，请稍后重试' },
      }));
    }
  };
  const historyRows = history?.rows ?? [];
  const recentRows = recent?.rows ?? [];
  const recentErrorText = recentError || (recent?.status === 'error' ? (recent.error || '最近做卡记录读取失败') : '');
  // 只有接口或行明确标记 fieldsIncomplete 才提示升级；不能再用「lastSwipeAt 为空」推断，
  // 否则新卡/近年卡（.80 本就没有刷卡记录）会被误报成助手没升级。
  const fieldsIncomplete = !!history?.fieldsIncomplete || historyRows.some((row) => row.fieldsIncomplete === true);
  // 发卡历史按人事资料添加时间倒序；相同时间再按发卡时间/序号倒序。
  const sortedHistoryRows = useMemo(() => [...historyRows].sort((a, b) => {
    const createdA = a.personCreatedAt && dayjs(a.personCreatedAt).isValid() ? dayjs(a.personCreatedAt).valueOf() : -Infinity;
    const createdB = b.personCreatedAt && dayjs(b.personCreatedAt).isValid() ? dayjs(b.personCreatedAt).valueOf() : -Infinity;
    if (createdA !== createdB) return createdB - createdA;
    const issuedA = a.issuedAt && dayjs(a.issuedAt).isValid() ? dayjs(a.issuedAt).valueOf() : -Infinity;
    const issuedB = b.issuedAt && dayjs(b.issuedAt).isValid() ? dayjs(b.issuedAt).valueOf() : -Infinity;
    if (issuedA !== issuedB) return issuedB - issuedA;
    return (b.sequence ?? 0) - (a.sequence ?? 0);
  }), [history]);
  const historyTotal = sortedHistoryRows.length;
  const historyPageCount = Math.max(1, Math.ceil(historyTotal / HISTORY_PAGE_SIZE));
  const safeHistoryPage = Math.min(historyPage, historyPageCount - 1);
  const recentTotal = recentRows.length;
  const recentPageCount = Math.max(1, Math.ceil(recentTotal / RECENT_PAGE_SIZE));
  const safeRecentPage = Math.min(recentPage, recentPageCount - 1);
  useEffect(() => { setHistoryPage((page) => Math.min(page, Math.max(0, Math.ceil(historyTotal / HISTORY_PAGE_SIZE) - 1))); }, [historyTotal]);
  useEffect(() => { setRecentPage((page) => Math.min(page, Math.max(0, Math.ceil(recentTotal / RECENT_PAGE_SIZE) - 1))); }, [recentTotal]);
  const historyView: CardRecordView[] = sortedHistoryRows
    .slice(safeHistoryPage * HISTORY_PAGE_SIZE, safeHistoryPage * HISTORY_PAGE_SIZE + HISTORY_PAGE_SIZE)
    .map((row, index) => ({
      ...row,
      fieldsIncomplete: row.fieldsIncomplete === true || !!history?.fieldsIncomplete,
      displayNo: historyTotal - (safeHistoryPage * HISTORY_PAGE_SIZE + index),
    }));
  const recentView: CardRecordView[] = recentRows
    .slice(safeRecentPage * RECENT_PAGE_SIZE, safeRecentPage * RECENT_PAGE_SIZE + RECENT_PAGE_SIZE)
    .map((row, index) => ({
      ...row,
      communityId: row.communityId ?? picked?.communityId ?? null,
      fieldsIncomplete: row.fieldsIncomplete === true || !!recent?.fieldsIncomplete,
      displayNo: safeRecentPage * RECENT_PAGE_SIZE + index + 1,
    }));
  const [moving,setMoving]=useState<CardRecordView|null>(null);
  const [moveRefresh,setMoveRefresh]=useState(0);
  const [deskRevision,setDeskRevision]=useState(0);
  const renderRecords = (rows: CardRecordView[]) => (
    <CardRecordsTable
      rows={rows}
      detailErrors={detailErrors}
      canEdit={canEdit}
      cardDetails={cardDetails}
      applyBusyIds={applyBusyIds}
      applyState={applyState}
      verifyState={verifyState}
      expandedId={expandedCardId}
      onToggle={toggleCardDetail}
      onApply={(row) => void applyCardToAccess(row)}
      onMove={setMoving}
      onGrant={(row) => void openGrant(row)}
      onVerify={(cardId) => void verifyGrant(cardId)}
    />
  );
  const visibleGrantOptions = grantOptions.filter((item) => (
    !grantSearch.trim()
    || item.buildingNo.includes(grantSearch.trim())
    || String(item.doorName || '').includes(grantSearch.trim())
  ));
  const capabilityTags = readinessCapabilityTags(readiness);

  return (
    <>
      {!historyHouse && <><div className="ph" style={{ marginBottom: 14 }}>
        <div>
          <div className="h1row"><ToneIcon kind="cards" /><h1 style={{ fontSize: 22 }}>门禁发卡</h1></div>
          <p>放卡查询或注销，按房号查看发卡历史。新卡请在收银台办理。</p>
        </div>
        <div className="act ac-cap-abilities">
          {capabilityTags.length ? capabilityTags.map((tag) => (
            <span key={tag.key} className={`tag ${tag.ok ? 'ok' : 'warn'}`} title={tag.title}>
              <Icon name={tag.ok ? 'check' : 'alert'} />{tag.text}
            </span>
          )) : readinessError ? (
            <span className="tag warn" title={readinessError}><Icon name="alert" />门禁能力状态未知</span>
          ) : (
            <span className="tag mute"><Icon name="refresh" />门禁能力读取中…</span>
          )}
        </div>
      </div>

      <div className="findBar" style={{ marginBottom: 14 }}>
        <HousePicker communities={communities} value={selection} shopValue={pickedShop}
          placeholder="搜索室号、商铺号或商铺名称"
          onPick={(p) => { setPicked(p); setPickedShop(null); setBatch(null); }}
          onShopPick={(p) => { setPicked(null); setPickedShop(p); setBatch(null); }}
          onClear={() => { setPicked(null); setPickedShop(null); setBatch(null); }}
          onIncomplete={() => { setPicked(null); setPickedShop(null); toast('请选择具体室号或商铺'); }} />
      </div>

      {canEdit&&<PendingTransfers refresh={deskRevision+moveRefresh} changed={()=>setRecentRetry(v=>v+1)}/>}
      {!pickedShop && <CardDesk key={deskRevision} renderRecord={row => renderRecords([{ ...row, displayNo: 1 }])} communityId={picked?.communityId} readiness={readiness} error={readinessError}
        editable={canEdit} refresh={()=>setReadinessRetry(v=>v+1)}
        changed={()=>{setHistoryRetry(v=>v+1);setRecentRetry(v=>v+1)}}/>}
      </>}
      {err ? <div className="note2" style={{ background: 'var(--dang-w)', color: 'var(--dang)', marginBottom: 12 }}><Icon name="alert" />{err}</div> : null}

      {pickedShop?.buildingId ? (
        <ShopCardBindings key={pickedShop.buildingId} shopId={pickedShop.buildingId} label={pickedShop.fullText}
          canEdit={canEdit} snapshotAt={recent?.refreshedAt} onRefresh={() => setRecentRetry(value => value + 1)} />
      ) : !picked ? (
        <div className="card" style={{ padding: '56px 20px', textAlign: 'center' }}>
          <Icon name="key" size={42} style={{ color: 'var(--ink4)', marginBottom: 10 }} />
          <div className="muted" style={{ fontSize: 15 }}>选择室号或商铺，查看发卡历史</div>
        </div>
      ) : (
        <>
          {!historyHouse && batch && <div className="card" style={{padding:16,marginBottom:14}}>
            <CardIssuanceProgress key={batch.id} id={batch.id} initial={batch}/>
            <button className="btn" onClick={()=>{setBatch(null);setHistoryRetry(v=>v+1)}}>结束 / 看结果</button>
          </div>}

          <div className="card" style={{ padding: '14px 16px', marginBottom: 14 }}>
            <div className="panelHd" style={{ marginBottom: 10 }}>
              <b>发卡历史</b>
              {historyRows.length ? <span className="tag mute" style={{ marginLeft: 8 }}>{historyRows.length} 张</span> : null}
              {historyRetrying ? <span className="tag warn" style={{ marginLeft: 8 }}>助手回传中，3 秒后重试…</span> : null}
              {history?.refreshedAt ? <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>更新于 {fmtCardTime(history.refreshedAt)}</span> : null}
            </div>
            {(fieldsIncomplete || historyRows.length>0) && <div className="issue-source">
              <Icon name="refresh" size={15}/>由现场助手从捷顺同步
              {fieldsIncomplete ? <span className="ac-field-hint">部分字段需升级现场助手后显示</span> : null}
            </div>}
            {historyError ? (
              <div className="note2" role="alert" style={{ color: 'var(--dang)' }}>
                <Icon name="alert" />{historyError}
                <button className="btn sm" style={{ marginLeft: 10 }} onClick={() => setHistoryRetry((value) => value + 1)}>重试</button>
              </div>
            ) : history === null ? <Loading text="读发卡记录…" /> : historyRows.length === 0 ? (
              <div className="issue-history-empty"><Icon name="key" size={18}/>该户在捷顺系统里没有发卡记录</div>
            ) : (
              <div data-testid="history-block">
                {renderRecords(historyView)}
                <Pager page={safeHistoryPage} pageCount={historyPageCount} total={historyTotal} onChange={setHistoryPage} testId="history-pager" />
              </div>
            )}
          </div>





        </>
      )}
      {!historyHouse && <div className="card" data-testid="recent-block" style={{ padding: '14px 16px', marginBottom: 14 }}>
        <div className="panelHd ac-recent-head" style={{ marginBottom: recentOpen ? 10 : 0, cursor: 'pointer' }} onClick={toggleRecent}>
          <b>最近 30 笔做卡记录</b>
          <span className="tag mute" style={{ marginLeft: 8 }}>{recentRows.length || 30} 笔</span>
          {recent?.status === 'pending' ? <span className="tag warn" style={{ marginLeft: 8 }}><Icon name="refresh" size={14} />助手回传中…</span> : null}
          {recent?.status === 'pending' && recentStalled ? (
            <button type="button" className="btn sm ac-recent-retry" style={{ marginLeft: 8 }} onClick={(event) => { event.stopPropagation(); setRecentRetry((value) => value + 1); }}>
              <Icon name="refresh" size={14} />重试
            </button>
          ) : null}
          {recent?.status === 'ready' && recent.refreshedAt ? <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>更新于 {formatBeijingDateTime(recent.refreshedAt, 'HH:mm')}</span> : null}
          {recent?.fieldsIncomplete ? <span className="ac-field-hint">部分字段需升级现场助手后显示</span> : null}
          <button type="button" className="btn sm" data-testid="recent-toggle" style={{ marginLeft: 'auto' }} aria-expanded={recentOpen} onClick={(event) => { event.stopPropagation(); toggleRecent(); }}>
            {recentOpen ? '收起 ▾' : '展开 ▸'}
          </button>
        </div>
        {recentOpen ? (
          <>
            {recentErrorText ? (
              <div className="note2" role="alert" style={{ color: 'var(--dang)' }}><Icon name="alert" />{recentErrorText}<button className="btn sm" style={{ marginLeft: 10 }} onClick={(event) => { event.stopPropagation(); setRecentRetry((value) => value + 1); }}>重试</button></div>
            ) : recent === null ? <Loading text="读最近做卡记录…" /> : null}
            {recent?.status === 'pending' && recentStalled && !recentErrorText ? (
              <div className="note2" style={{ marginBottom: 10 }}><Icon name="refresh" size={14} />助手回传较慢，已暂停自动刷新，可点「重试」继续查询。</div>
            ) : null}
            {recent && recentRows.length ? (
              <>
                {renderRecords(recentView)}
                <Pager page={safeRecentPage} pageCount={recentPageCount} total={recentTotal} onChange={setRecentPage} testId="recent-pager" />
              </>
            ) : recent && !recentErrorText && recent.status === 'ready' ? (
              <div className="muted">暂无最近做卡记录</div>
            ) : recent && !recentErrorText && recent.status === 'pending' && !recentStalled ? (
              <div className="muted"><Icon name="refresh" size={14} /> 助手回传中，稍后自动刷新…</div>
            ) : null}
          </>
        ) : <div className="muted" style={{ fontSize: 12 }}>最近做卡记录默认折叠，点「展开」后加载。</div>}
      </div>}

      {moving && <RoomEdit row={moving} communities={communities} close={()=>{setMoving(null);setMoveRefresh(v=>v+1)}}
        saved={()=>{
          setDeskRevision(v=>v+1); setCardDetails({}); setVerifyState({}); setExpandedCardId(null);
          setHistoryRetry(v=>v+1); setRecentRetry(v=>v+1);
        }}/>}
      <Sheet open={!!grantCard} onClose={closeGrant} width={640} title="授权楼栋" subtitle={grantCard ? '卡 ' + (grantCard.icCardNo || grantCard.wgCardNo || '—') + ' · ' + cardRegistrationName(grantCard) : ''}>
        {grantCard ? (
          <>
            {grantBusy&&<div className="note2" role="status" data-testid="grant-polling" style={{display:'grid',gap:6}}>
              <span>{!grantPolling?'正在提交':grantResults?.some(r=>r.status==='等待设备确认')?'等待设备确认':'正在查询授权进度'}
                {' · 已等待 '+elapsed+' 秒 · 已处理 '+(grantResults?.filter(r=>r.ok||r.status==='失败').length||0)+' / '+grantSelected.length+' 栋'}</span>
              <progress aria-label="本次等待时间" style={{width:'100%',height:10}} max={15} value={elapsed}/>
              <small>最多等待 15 秒，关闭不影响处理。</small>
            </div>}
            {grantError ? <div className="note2" role="alert" style={{background:watching?'var(--warn-w)':'var(--dang-w)',color:watching?'var(--ink)':'var(--dang)'}} data-testid="grant-error"><Icon name="alert" />{grantError}</div> : null}
            {grantResults ? (
              <div className="ac-results">
                {grantResults.map((result, index) => <div key={result.buildingNo + index} className={result.ok ? 'ok' : result.status === '失败' ? 'dang' : 'warn'}><b>{result.buildingNo} 号楼</b><span>{result.status==='失败'?
                  (grantMode==='add'?'上传门栋权限失败':'撤销门栋权限失败')+'，'+result.detail:
                  result.ok?(grantMode==='add'?'授权成功':'撤销成功'):result.status}</span></div>)}
              </div>
            ) : null}
            {!grantBusy&&!watching&&!uncertain&&!grantFailed&&<><div className="ac-grant-tools">
              <input className="in" placeholder="搜索楼栋 / 门名" value={grantSearch} onChange={(event) => setGrantSearch(event.target.value)} />
              <div className="chips">
                <button className={'chip ' + (grantMode === 'add' ? 'on' : '')} disabled={grantBusy||watching||uncertain} onClick={() => {setGrantMode('add');setGrantResults(null);setGrantFailed(false);setGrantError('')}}>添加权限</button>
                <button className={'chip ' + (grantMode === 'remove' ? 'on' : '')} disabled={grantBusy||watching||uncertain} onClick={() => {setGrantMode('remove');setGrantResults(null);setGrantFailed(false);setGrantError('')}}>撤销权限</button>
              </div>
            </div>
            {grantOptionsLoading ? <Loading text="读取该小区二期联网门禁门栋…" /> : grantOptionsError ? (
              <div className="note2" role="alert" style={{ background: 'var(--dang-w)', color: 'var(--dang)' }}><Icon name="alert" />{grantOptionsError}</div>
            ) : (
              <>
                {grantHomeBuilding ? (
                  <div className="note" style={{ marginBottom: 8 }}>
                    本房所在楼栋：<b>{grantHomeBuilding} 号楼</b>
                    {grantSelected.includes(grantHomeBuilding) ? ' · 已默认勾选' : ' · 未勾选'}
                  </div>
                ) : null}
                <div className="ac-building-list">
                  {visibleGrantOptions.map((building) => (
                    <label key={building.buildingNo} className="ac-building-item">
                      <input
                        type="checkbox"
                        data-grant-building={building.buildingNo} disabled={grantBusy||watching||uncertain}
                        checked={grantSelected.includes(building.buildingNo)}
                        onChange={(event) => {setGrantResults(null);setGrantFailed(false);setGrantError('');setGrantSelected((prev) => event.target.checked ? [...prev, building.buildingNo] : prev.filter((no) => no !== building.buildingNo))}}
                      />
                      <span>{building.buildingNo} 号楼{building.doorName ? ' · ' + building.doorName : ''}</span>
                    </label>
                  ))}
                  {!visibleGrantOptions.length ? <div className="muted">{grantSearch.trim() ? '没有匹配门栋' : '该小区没有可授权的二期联网门禁门栋'}</div> : null}
                </div>
              </>
            )}
            </>}
            <div className="ac-dialog-foot">
              <button className="btn" onClick={closeGrant}>{grantBusy||watching?'关闭，稍后查看':'关闭'}</button>
              {uncertain?<button className="btn p" onClick={()=>{
                const id=grantCard.id;
                closeGrant();setExpandedCardId(id);
                setDetailErrors(prev=>({...prev,[id]:''}));
                void refreshCardDetail(id).catch(()=>setDetailErrors(prev=>({...prev,[id]:'操作记录读取失败，请重试'})));
              }}>查看操作日志</button>:<button className="btn p" disabled={grantBusy||grantOptionsLoading||(!grantSelected.length&&!watching)} onClick={()=>void submitGrant()}>
                {grantBusy?(grantPolling?'查询中…':'提交中…'):watching?'查询进度':grantFailed?'重试失败楼栋':grantMode==='add'?'确认授权':'确认撤销'}
              </button>}
            </div>
          </>
        ) : null}
      </Sheet>

    </>
  );
}

type RoomEditReply={id:string;stage:string;fault?:string;newName?:string;uid?:string;communityId:number;
  route?:Array<{id:number;buildingNo:string}>};
const transferLabels:Record<string,string>={
  move:'正在修改捷顺房号',moveProfile:'捷顺已修改，待同步二期门禁资料',
  moveRevoke:'二期房号已同步，原楼栋撤权待确认，新楼栋尚未授权',
  moveGrant:'原楼栋已撤权，新楼栋授权待确认',
};
function PendingTransfers({refresh,changed}:{refresh:number;changed:()=>void}){
  const [rows,setRows]=useState<RoomEditReply[]>([]);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState('');
  const [revision,bump]=useState(0);
  useEffect(()=>{
    let active=true;
    let timer=0;
    const update=async()=>{
      try{
        const current=await request<RoomEditReply[]>({method:'POST',url:'/access-card-issuance/desk/pendingMoves',data:{}});
        if(!active||!Array.isArray(current))return;
        setRows(current);setError('');
        if(current.length)timer=window.setTimeout(update,5000);
      }catch(e){if(active)setError(e instanceof Error?e.message:'门禁同步进度读取失败')}
    };
    void update();
    return ()=>{active=false;clearTimeout(timer)};
  },[refresh,revision]);
  const retry=async(row:RoomEditReply)=>{
    if(busy)return;
    setBusy(row.id);
    try{
      await request({method:'POST',url:'/access-card-issuance/desk/retryMove',data:{id:row.id,communityId:row.communityId}});
      bump(v=>v+1);changed();
    }catch(e){setError(e instanceof Error?e.message:'请重新查询进度')}
    finally{setBusy('')}
  };
  if(!rows.length&&!error)return null;
  return <section className="card" style={{padding:16,marginBottom:14}}>
    <b>房号修改 · 待确认</b>
    {rows.map(row=><div key={row.id} style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap',marginTop:10}}>
      <b>{row.uid} · {row.newName}</b>{row.route&&<span>{row.route[0].buildingNo} 号楼 → {row.route[1].buildingNo} 号楼</span>}<span>{transferLabels[row.stage]}</span>
      {row.fault&&<><span role="alert">{row.fault}</span><button className="btn sm" disabled={!!busy}
        onClick={()=>void retry(row)}>{busy===row.id?'提交中…':'重试当前步骤'}</button></>}
    </div>)}
    {error&&<div role="alert">{error}</div>}
    <button className="btn sm" onClick={()=>bump(v=>v+1)}>刷新进度</button>
  </section>;
}
function RoomEdit({row,communities,close,saved}:{
  row:CardRecordView; communities:React.ComponentProps<typeof HousePicker>['communities'];
  close:()=>void;saved:()=>void;
}){
  const [house,pick]=useState<PickedHouse|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,fail]=useState('');
  const [result,finish]=useState('');
  const [progress,show]=useState<RoomEditReply|null>(null);
  const [pending,setPending]=useState('');
  const submit=async()=>{
    if(!house||busy)return;
    setBusy(true);fail('');
    const communityId=house.communityId;
    const status=(id:string)=>request<RoomEditReply>({method:'POST',url:'/access-card-issuance/desk/status',data:{id,communityId}});
    try{
      let job=pending?await status(pending):await request<RoomEditReply>({method:'POST',url:'/access-card-issuance/desk/move',
        data:{sourceId:row.id,uid:row.icCardNo?.trim().toUpperCase(),personName:row.personName,
          houseId:house.houseId,target:[house.lane,house.buildingNo,house.roomNo].filter(Boolean).join('/')}});
      setPending(job.id);
      show(job);
      for(let n=0;n<40&&!job.fault&&transferLabels[job.stage];n++){
        await new Promise(resolve=>setTimeout(resolve,750));
        job=await status(job.id);show(job);
      }
      if(job.stage==='moved'&&job.newName){
        finish(job.newName);saved();
      }else if(job.fault){
        if(job.newName){saved();fail(job.fault+'。请关闭后在「房号修改 · 待确认」重试当前步骤。')}
        else{setPending('');fail(job.fault)}
      }else{if(job.newName)saved();fail('尚未收到全部回执，请查询进度。')}
    }catch(e){fail(e instanceof Error?e.message:'修改结果未确认，请核对原登记');}
    finally{setBusy(false)}
  };
  return <Sheet open width={510} title="修改房号" subtitle="捷顺人事资料" onClose={()=>{if(!busy)close()}}>
    <div style={{display:'grid',gap:16,padding:20,overflowY:'auto'}}>
      <div>IC 卡号　<b>{row.icCardNo}</b></div>
      <div>原登记　<b>{row.personName}</b></div>
      {result?<><div role="status">捷顺已回读，新登记为 <b>{result}</b></div>
        <div>{!progress?.route?'一期登记已修改，原卡不变。':progress.route[0].id===progress.route[1].id?
          '二期门禁房号已同步，同楼栋权限不变。':
          '二期门禁房号已同步，'+progress.route[0].buildingNo+' 号楼撤权和 '+progress.route[1].buildingNo+' 号楼授权均已确认。'}</div>
        <button className="btn p" onClick={close}>完成</button></>:<>
        <div role="group" aria-label="新房号"><div style={{marginBottom:8}}>新房号</div>
          <HousePicker communities={communities.filter(c=>!row.communityId||c.id===row.communityId)}
            value={house} disabled={busy||!!pending} placeholder="请选择同一小区的楼栋和室号"
            onPick={h=>{pick(h);fail('')}} onClear={()=>pick(null)} onIncomplete={()=>pick(null)}/>
        </div>
        {house&&<b>{house.text}</b>}
        {house&&/二期/.test(house.communityName)&&Number(row.personName?.split('/')[1])!==Number(house.buildingNo)&&
          <div className="note2">确认后将撤销 {row.personName?.split('/')[1]} 号楼权限，再授权 {house.buildingNo} 号楼。</div>}
        <div className="muted">保存时按新房号在捷顺的最大尾号加 1，首次登记从 1 开始。</div>
        <div>二期同步门禁房号。同楼栋保留权限，跨楼栋先撤销原楼栋权限，再下发新楼栋权限。其他楼栋权限不变。</div>
        {progress&&transferLabels[progress.stage]&&<div role="status">{transferLabels[progress.stage]}</div>}
        {error&&<div role="alert" style={{color:'var(--dang)'}}>{error}</div>}
        <button className="btn p" disabled={!house||busy} onClick={submit}>{busy?'正在等待回执…':pending?'查询修改结果':'确认修改并同步捷顺'}</button>
      </>}
    </div>
  </Sheet>;
}
