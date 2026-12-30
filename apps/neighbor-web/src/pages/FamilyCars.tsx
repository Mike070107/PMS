import CellDetail from '@/components/CellDetail';
import { formatBeijingDateTime, sortTimelineNewestFirst } from '@pms/shared-types';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { accessCardIssuance, request } from '@pms/api-client';
import Icon from '@/components/Icon';
import ImagePreviewButton from '@/components/ImagePreviewButton';
import { Loading, Sheet, toast } from '@/components/ui';
import { dayjs } from '@/lib/format';
import { can } from '@/lib/perm';
import { useSession } from '@/lib/auth';
import ToneIcon from '@/components/ToneIcon';
import { RegistrationTermEditor, RegistrationTermSummary, type RegistrationTerm } from '@/components/VehicleRegistrationTerm';

interface FamilyCar {
  id: number; houseId: number; lane: string; buildingNo: string; roomNo: string; roomKey: string;
  ownerName: string; carOwnerName: string; carOwnerPhone: string; relation: string; plate: string;
  status: string; statusLabel: string; mode: 'new' | 'existing'; startDate: string | null; endDate: string | null;
  daysLeft: number | null; expiringSoon: boolean; garages: string[]; garageNumbers: Record<string, string>;
  fileCount: number; lastError: string | null; createdAt: string;
  registrationTerm?: RegistrationTerm;
}
interface FamilyMaterials {
  id: number; plate: string;
  files: Array<{ index: number; fileName: string; contentType: string; fileUrl: string; source: string; uploadedAt?: string }>;
}
interface FamilyDetail extends FamilyCar {
  dataVersion: number;
  files: Array<{ index: number; fileName: string; contentType: string; fileUrl: string; source: string }>;
  officeNote: string; managerNote: string; log: Array<{ at: string; userName: string; action: string; note?: string }>;
}

const GARAGE: Record<string, string> = { phase1: '一期地面', phase2: '二期地面', main: '二期大车库', civil: '二期人防' };
const FAMILY_FILTERS: Array<[string, string]> = [['', '全部'], ['office', '待办公室审核'], ['manager', '待经理审核'], ['returned', '退回补正'], ['opening', '开通中'], ['active', '已生效'], ['expired', '已过期'], ['upload', '待上传资料']];
const familyTone = (s: string) => (s === 'active' ? 'ok' : ['expired', 'void'].includes(s) ? 'mute' : s === 'returned' ? 'dang' : 'warn');

export default function FamilyCars() {
  useSession();
  const canFamily = ['family-cars', 'family-cars-approve', 'app:family-car-approve', 'app:approve-business-manager'].some(key => can(key, 'view'));
  const [q, setQ] = useState(() => new URLSearchParams(window.location.search).get('plate') || '');
  const [kw, setKw] = useState(q);
  if (!canFamily) return null;
  return (
    <>
      <div className="ph" style={{ marginBottom: 14, flexWrap: 'wrap' }}>
        <div><div className="h1row"><ToneIcon kind="plates" /><h1 style={{ fontSize: 22 }}>亲情车管理</h1></div><p>亲情车登记、资料审核、有效期与授权车库；到期续登 · 失败重试</p></div>
        <form style={{ display: 'flex', gap: 8, minWidth: 0, maxWidth: '100%' }} onSubmit={(e) => { e.preventDefault(); setKw(q.trim()); }}>
          <input className="in" style={{ width: 260, minWidth: 0, flex: 1 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="车牌 / 房号 / 姓名 / 电话" />
          <button className="btn p"><Icon name="search" size={16} />查询</button>
        </form>
      </div>
      <FamilyList kw={kw} />
    </>
  );
}

function FamilyList({ kw }: { kw: string }) {
  const [status, setStatus] = useState(() => new URLSearchParams(window.location.search).get('status') || '');
  const [rows, setRows] = useState<FamilyCar[] | null>(null);
  const [open, setOpen] = useState<FamilyDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const actionBusy = useRef(false);
  const [note, setNote] = useState('');
  const [editingTerm, setEditingTerm] = useState(false);
  const [termDraft, setTermDraft] = useState<RegistrationTerm>({ mode: 'months', months: 12 });
  const [qr, setQr] = useState<{ plate: string; dataUrl: string; expiresAt: string } | null>(null);
  const canEdit = can('family-cars', 'edit');
  // 与亲情车控制器 MANAGER 保持一致；旧采购经理键不授予亲情车审批权。
  const canManager = ['family-cars-approve', 'app:family-car-approve', 'app:approve-business-manager'].some(key => can(key, 'edit'));
  const [error, setError] = useState('');
  const [paging, setPaging] = useState({ kw, page: 1, pageSize: 20 });
  // 查询词属于页码身份；新词在首帧即用第一页，不由 effect 二次重置。
  const page = paging.kw === kw ? paging.page : 1;
  // React 的同组件 render 状态调整：提交新词前归一化页码，禁止 A→B→A 复用旧页。
  if (paging.kw !== kw) setPaging({ ...paging, kw, page: 1 });
  const pageSize = paging.pageSize;
  const [meta, setMeta] = useState<{ total: number; page: number; pageSize: number } | null>(null);
  const generation = useRef(0);
  const mounted = useRef(false);
  const detailGeneration = useRef(0);
  const materialsGeneration = useRef(0);
  const [materials, setMaterials] = useState<{ id: number; plate: string; files: FamilyMaterials['files'] | null; error: string } | null>(null);
  const readMaterials = async (c: { id: number; plate: string }) => {
    if (!mounted.current) return;
    const turn = ++materialsGeneration.current;
    ++detailGeneration.current; setOpen(null);
    setMaterials({ id: c.id, plate: c.plate, files: null, error: '' });
    try {
      const r = await request<FamilyMaterials>({ method: 'GET', url: `/family-cars/${c.id}/materials` });
      if (!mounted.current || turn !== materialsGeneration.current) return;
      if (!r || r.id !== c.id || r.plate !== c.plate || !Array.isArray(r.files) || r.files.some(f => !f || !Number.isSafeInteger(f.index) || typeof f.fileName !== 'string' || typeof f.contentType !== 'string' || typeof f.fileUrl !== 'string' || typeof f.source !== 'string')) throw new Error('服务返回的办理资料格式异常，请重试');
      setMaterials({ id: c.id, plate: c.plate, files: r.files, error: '' });
    } catch (e) {
      if (!mounted.current || turn !== materialsGeneration.current) return;
      setMaterials({ id: c.id, plate: c.plate, files: null, error: e instanceof Error && /[\u3400-\u9fff]/.test(e.message) ? e.message : '服务或网络暂时异常，请稍后重试' });
    }
  };
  const load = useCallback(() => {
    if (!mounted.current) return;
    const turn = ++generation.current;
    setRows(null);
    setMeta(null);
    setOpen(null);
    ++detailGeneration.current;
    ++materialsGeneration.current; setMaterials(null);
    setError('');
    request<{ rows: FamilyCar[]; today: string; total: number; page: number; pageSize: number }>({ url: '/family-cars', query: { page, pageSize, ...(status ? { status } : {}), ...(kw ? { q: kw } : {}) } })
      .then((r) => {
        if (turn !== generation.current) return;
        const list = Array.isArray(r) ? r : r?.rows;
        if (!Array.isArray(list) || list.some(c => !c || typeof c !== 'object' || typeof c.id !== 'number' || typeof c.plate !== 'string' || (c.garages != null && !Array.isArray(c.garages)))) {
          throw new Error('服务返回的数据格式异常，请重试；若仍失败请联系管理员');
        }
        if (Array.isArray(r) || r.total == null) throw new Error('服务尚未支持分页，请联系管理员升级服务后重试；暂未获取总数');
        if (!Number.isSafeInteger(r.total) || r.total < 0 || !Number.isSafeInteger(r.page) || r.page < 1 || r.page > Math.max(1, Math.ceil(r.total / r.pageSize)) || ![20, 50, 100].includes(r.pageSize) || r.pageSize !== pageSize || list.length > r.pageSize || list.length > r.total) throw new Error('服务返回的分页数据格式异常，请重试');
        setMeta({ total: r.total, page: r.page, pageSize: r.pageSize });
        setRows(list);
      })
      .catch((e: unknown) => {
        if (turn !== generation.current) return;
        setError(e instanceof Error && /[\u3400-\u9fff]/.test(e.message) ? e.message : '服务或网络暂时异常，请稍后重试');
      });
  }, [status, kw, page, pageSize]);
  useEffect(() => {
    mounted.current = true;
    load();
    // 单调代次：包括 A→B→A、重试和卸载，不让迟到成功或错误覆盖当前状态。
    return () => { mounted.current = false; ++generation.current; ++detailGeneration.current; ++materialsGeneration.current; };
  }, [load]);
  const detail = async (id: number) => {
    const turn = ++detailGeneration.current;
    ++materialsGeneration.current; setMaterials(null);
    try {
      const r = await request<FamilyDetail>({ url: `/family-cars/${id}` });
      if (mounted.current && turn === detailGeneration.current) { setOpen(r); setNote(''); setEditingTerm(false); setTermDraft(r.registrationTerm ?? { mode: 'months', months: 12 }); }
    } catch { if (mounted.current && turn === detailGeneration.current) toast('办理详情读取失败，请重新点击办理详情重试'); }
  };
  const initialDetail = useRef(Number(new URLSearchParams(window.location.search).get('detail')));
  useEffect(() => {
    const id = initialDetail.current;
    if (id > 0 && rows) {
      initialDetail.current = 0;
      void detail(id);
    }
  }, [rows]);
  const toggleDetail = (id: number) => {
    if (open?.id === id) { ++detailGeneration.current; setOpen(null); } else void detail(id);
  };
  const act = async (label: string, fn: () => Promise<unknown>) => {
    if (actionBusy.current) return;
    actionBusy.current = true;
    setBusy(true);
    try { await fn(); toast(`${label}：已提交`); setNote(''); load(); if (open) await detail(open.id); }
    catch (e) { toast(e instanceof Error ? e.message : `${label}失败`); }
    finally { actionBusy.current = false; setBusy(false); }
  };
  // 续登一年：旧库查重 → 新登记（带上上一年的信息），业主扫码上传今年的资料
  const renew = (c: FamilyDetail) => act('续登', async () => {
    let qy = await accessCardIssuance.createParkingQuery(c.plate);
    for (let i = 0; i < 24 && (qy.status === 'pending' || qy.status === 'running'); i += 1) {
      await new Promise((ok) => window.setTimeout(ok, 1500));
      qy = await accessCardIssuance.parkingQuery(qy.id);
    }
    if (qy.status !== 'completed') throw new Error(qy.status === 'failed' ? (qy.error || '旧库查重失败') : '现场停车库没有回应，请稍后再试');
    const r = await request<{ qr?: { qrDataUrl: string; expiresAt: string } }>({ method: 'POST', url: '/family-cars', data: {
      houseId: c.houseId, plate: c.plate, duplicateCheckQueryId: qy.id, ownerFill: true, previousId: c.id,
      carOwnerName: c.carOwnerName, carOwnerPhone: c.carOwnerPhone, relation: c.relation, garages: c.garages, garageNumbers: c.garageNumbers,
    } });
    if (r.qr) setQr({ plate: c.plate, dataUrl: r.qr.qrDataUrl, expiresAt: r.qr.expiresAt });
  });

  // 从现场旧停车库（一期 / 二期）拉亲情车清单：助手只读查询 → 先核对 → 确认后导入
  type PullRow = { plate: string; room: string; verdict: 'imported' | 'would_import' | 'skipped' | 'failed'; message: string };
  const [pull, setPull] = useState<{ step: 'running' | 'review' | 'done'; text: string; rows?: unknown[]; results?: PullRow[]; summary?: { imported: number; skipped: number; failed: number } } | null>(null);
  // 接口返回 { dryRun, summary, rows }（逐行结果在 rows 里）
  const runImport = async (rows: unknown[], dryRun: boolean) => {
    const r = await request<{ summary: { imported: number; skipped: number; failed: number }; rows: PullRow[] }>({ method: 'POST', url: '/family-cars/import', data: { rows, dryRun } });
    return { summary: r.summary, results: r.rows ?? [] };
  };
  const startPull = async () => {
    setPull({ step: 'running', text: '正在通过数据同步助手读取一期、二期旧停车库…' });
    try {
      const job = await request<{ id: number }>({ method: 'POST', url: '/family-cars/legacy-pull' });
      let r: { status: string; error?: string | null; rows: unknown[] } = { status: 'pending', rows: [] };
      for (let i = 0; i < 60 && (r.status === 'pending' || r.status === 'running'); i += 1) {
        await new Promise((ok) => window.setTimeout(ok, 2000));
        r = await request({ url: `/family-cars/legacy-pull/${job.id}` });
      }
      if (r.status !== 'completed') throw new Error(r.status === 'failed' ? (r.error || '旧库读取失败') : '现场助手 2 分钟内没有回应，请稍后再试');
      if (!r.rows.length) { setPull({ step: 'done', text: '旧停车库里没有车辆授权类型为「亲情车」的车' }); return; }
      const all: PullRow[] = []; let sum = { imported: 0, skipped: 0, failed: 0 }; let would = 0;
      for (let i = 0; i < r.rows.length; i += 500) {
        const res = await runImport(r.rows.slice(i, i + 500), true);
        all.push(...res.results); sum = { imported: 0, skipped: sum.skipped + res.summary.skipped, failed: sum.failed + res.summary.failed };
        would += res.results.filter((x) => x.verdict === 'would_import').length;
      }
      setPull({ step: 'review', text: `旧库共 ${r.rows.length} 辆亲情车：可导入 ${would} 辆；已在列表 / 跳过 ${sum.skipped} 辆；不能导入 ${sum.failed} 辆（多为旧库没登记房号，原因见下表，需核实后手动登记）`, rows: r.rows, results: all, summary: sum });
    } catch (e) { setPull({ step: 'done', text: e instanceof Error ? e.message : '拉取失败' }); }
  };
  const confirmPull = async () => {
    if (!pull?.rows) return;
    setPull({ ...pull, step: 'running', text: '正在导入…' });
    try {
      const all: PullRow[] = []; const sum = { imported: 0, skipped: 0, failed: 0 };
      for (let i = 0; i < pull.rows.length; i += 500) {
        const res = await runImport(pull.rows.slice(i, i + 500), false);
        all.push(...res.results); sum.imported += res.summary.imported; sum.skipped += res.summary.skipped; sum.failed += res.summary.failed;
      }
      setPull({ step: 'done', text: `已导入 ${sum.imported} 辆，跳过 ${sum.skipped} 辆，失败 ${sum.failed} 辆（旧库已生效的直接记为已生效，已过期的记为已过期）`, results: all, summary: sum });
      load();
    } catch (e) { setPull({ ...pull, step: 'review', text: e instanceof Error ? e.message : '导入失败' }); }
  };

  return (
    <>
      <div className="quickMonths" style={{ marginTop: 0, marginBottom: 10, flexWrap: 'wrap', overflowX: 'auto', maxWidth: '100%' }}>
        {FAMILY_FILTERS.map(([k, l]) => <button key={k} className={`chip ${status === k ? 'on' : ''}`} onClick={() => { setStatus(k); setPaging({ kw, page: 1, pageSize }); }}>{l}</button>)}
        {canEdit ? <button className="btn sm" style={{ marginLeft: 'auto' }} disabled={pull?.step === 'running'} onClick={() => void startPull()}><Icon name="sync" size={15} />从旧停车库拉取</button> : null}
      </div>
      {pull ? (
        <div className="card" style={{ padding: 14, marginBottom: 12 }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <b style={{ flex: 1, minWidth: 260 }}>{pull.step === 'running' ? '⏳ ' : ''}{pull.text}</b>
            {pull.step === 'review' ? <button className="btn p sm" onClick={() => void confirmPull()}>确认导入</button> : null}
            {pull.step !== 'running' ? <button className="btn sm" onClick={() => setPull(null)}>收起</button> : null}
          </div>
          {pull.results?.some((x) => x.verdict !== 'would_import' && x.verdict !== 'imported') ? (
            <div className="t-scroll" style={{ maxHeight: 260, overflow: 'auto', marginTop: 10 }}>
              <table className="t"><thead><tr><th>车牌</th><th>旧库房号</th><th>结果</th><th>原因</th></tr></thead>
                <tbody>{pull.results.filter((x) => x.verdict !== 'would_import' && x.verdict !== 'imported').map((x, i) => (
                  <tr key={i}><td className="nw"><b className="plate">{x.plate}</b></td><td className="nw">{x.room}</td><td className="nw">{x.verdict === 'failed' ? <span className="tag dang">没导入</span> : <span className="tag mute">跳过</span>}</td><td><CellDetail text={x.message || ''} title="导入说明"/></td></tr>
                ))}</tbody></table>
            </div>
          ) : null}
        </div>
      ) : null}
      {qr ? (
        <div className="card np-card" style={{ marginBottom: 12, display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' }}>
          <ImagePreviewButton fileUrl={qr.dataUrl} fileName="亲情车续登二维码" style={{ flexShrink: 0 }}><img src={qr.dataUrl} alt="亲情车续登二维码" style={{ width: 160, height: 160 }} /></ImagePreviewButton>
          <div><b>{qr.plate} 续登：请业主扫码上传今年的资料</b><div className="muted">有效至 {formatBeijingDateTime(qr.expiresAt, 'HH:mm')}（1 小时）· 业主可拍下二维码回家再扫</div>
            <button className="btn sm" style={{ marginTop: 8 }} onClick={() => setQr(null)}>收起</button></div>
        </div>
      ) : null}
      {error ? <div className="card" role="alert" data-testid="family-cars-error">
        <p>亲情车查询失败：{error}</p><button className="btn sm" onClick={load}>重试</button>
      </div> : rows === null ? <div role="status" data-testid="family-cars-loading"><Loading />正在查询亲情车…</div> : (
        <div className="card t-scroll" style={{ overflowX: 'auto', containerType: 'inline-size' }}>
          <table className="tbl family-case-table" data-testid="family-cars-table">
            <thead><tr><th>车牌</th><th>房号</th><th>车主 · 关系</th><th>授权车库</th><th>有效期</th><th>状态</th><th>办理资料</th><th>问题</th><th>操作</th></tr></thead>
            <tbody>
              {rows.map((c) => (
                <Fragment key={c.id}>
                  <tr key={c.id} className={open?.id === c.id ? 'sel' : ''} onClick={() => toggleDetail(c.id)}>
                    <td><b className="plate">{c.plate}</b></td>
                    <td data-label="房号">{c.roomKey}<div className="muted" style={{ fontSize: 13 }}>{c.ownerName}</div></td>
                    <td data-label="车主">{c.carOwnerName || '—'}{c.relation ? ` · ${c.relation}` : ''}<div className="muted" style={{ fontSize: 13 }}>{c.carOwnerPhone}</div></td>
                    <td data-label="车库">{(c.garages ?? []).map((g) => <span key={g} className="tag mute" style={{ marginRight: 4 }}>{GARAGE[g] || g}{c.garageNumbers?.[g] ? ` ${c.garageNumbers[g]}` : ''}</span>)}</td>
                    <td data-label="有效期">{c.startDate ? `${c.startDate} ~ ${c.endDate}` : '—'}{c.daysLeft != null ? <div className="muted" style={{ fontSize: 13, color: c.expiringSoon ? 'var(--dang)' : undefined }}>剩 {c.daysLeft} 天</div> : null}</td>
                    <td><span className={`tag ${familyTone(c.status)}`}>{c.statusLabel}</span></td>
                    <td className="nw"><button className="btn sm" data-testid={`family-cars-materials-${c.id}`} onClick={e => { e.stopPropagation(); void readMaterials(c); }}>{c.fileCount > 0 ? `查看资料（${c.fileCount}）` : '暂无资料'}</button></td>
                    <td style={{ color: 'var(--dang)', fontSize: 13.5, maxWidth: 260 }}><CellDetail text={c.lastError || ''} title="亲情车办理异常"/></td>
                    <td className="nw"><button className="btn sm" onClick={e => { e.stopPropagation(); toggleDetail(c.id); }}>{c.status === 'office' && canEdit ? '办公室审核' : c.status === 'manager' && canManager ? '经理审核' : '办理详情'}</button></td>
                  </tr>
                  {materials?.id === c.id ? <tr style={{ cursor: 'default' }}><td colSpan={9} style={{ background: 'var(--sunken)', padding: 14 }}>
                    <section data-testid="family-cars-materials" aria-label={`${materials.plate} 办理资料`}>
                      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 10 }}><b>{materials.plate} · 办理资料</b><button className="btn sm" onClick={() => { ++materialsGeneration.current; setMaterials(null); }}>关闭资料</button></div>
                      {materials.error ? <div role="alert">办理资料读取失败：{materials.error} <button className="btn sm" onClick={() => void readMaterials(c)}>重试资料</button></div> : materials.files === null ? <div role="status"><Loading />正在读取办理资料…</div> : <div className="np-files">
                        {materials.files.map(f => f.contentType.startsWith('image/')
                          ? <ImagePreviewButton key={f.index} fileUrl={f.fileUrl} fileName={f.fileName} files={materials.files!.filter(item => item.contentType.startsWith('image/'))}><img src={f.fileUrl} alt={f.fileName} /></ImagePreviewButton>
                          : <a key={f.index} href={f.fileUrl} target="_blank" rel="noreferrer" title={f.fileName} aria-label={f.fileName}><span className="np-pdf"><Icon name="file" size={22} />{f.contentType === 'application/pdf' ? 'PDF' : '文件'}</span></a>)}
                        {!materials.files.length ? <span className="muted">还没有办理资料</span> : null}
                      </div>}
                    </section>
                  </td></tr> : null}
                </Fragment>
              ))}
              {!rows.length ? <tr style={{ cursor: 'default' }}><td colSpan={9} className="muted" style={{ textAlign: 'center', padding: 26 }}>没有亲情车登记</td></tr> : null}
            </tbody>
          </table>
        </div>
      )}
      {open && <Sheet open title={open.plate + ' · 办理详情'} subtitle={open.roomKey + ' · ' + open.statusLabel} width={660} onClose={() => { ++detailGeneration.current; setOpen(null); setNote(''); }}>
        <section data-testid="family-cars-detail-panel" className="family-case-detail">
          <p className="note2">{open.status === 'office' || open.status === 'returned' ? '下一步：办公室核对申请资料和期限，再提交经理。' : open.status === 'manager' ? '下一步：物业经理核对资料后通过或退回。' : open.status === 'opening' && open.lastError?.startsWith('车库授权失败') ? '经理已审核通过。车库授权失败，请核对下方原因后重试原申请。' : open.status === 'opening' ? '审核已通过，正在办理停车库开通。可在下方核对执行结果。' : open.statusLabel}</p>
          <h3>申请资料</h3><div className="np-files" style={{ marginBottom: 10 }}>
            {(open.files ?? []).map(f => f.contentType.startsWith('image/')
              ? <ImagePreviewButton key={f.index} fileUrl={f.fileUrl} fileName={f.fileName} files={open.files.filter(item => item.contentType.startsWith('image/'))}><img src={f.fileUrl} alt={f.fileName} /></ImagePreviewButton>
              : <a key={f.index} href={f.fileUrl} target="_blank" rel="noreferrer" title={f.fileName}><span className="np-pdf"><Icon name="file" size={22} />{f.contentType === 'application/pdf' ? 'PDF' : '文件'}</span></a>)}
            {!open.files.length ? <span className="muted">还没有资料</span> : null}
          </div>
          <div style={{ marginBottom: 12 }}><RegistrationTermSummary term={open.registrationTerm} /></div>
          {canEdit && ['upload', 'office', 'returned'].includes(open.status) ? <div style={{ marginBottom: 12, maxWidth: 520 }}>
            {editingTerm ? <>
              <RegistrationTermEditor value={termDraft} onChange={setTermDraft} disabled={busy} />
              <div className="muted" style={{ marginTop: 8 }}>修改期限后，原办公室确认与经理审批失效，需重新审核。</div>
              <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                <button className="btn p sm" disabled={busy} onClick={() => act('保存申请期限', () => request({ method: 'PATCH', url: `/family-cars/${open.id}`, data: { registrationTerm: termDraft } }))}>保存期限</button>
                <button className="btn sm" disabled={busy} onClick={() => setEditingTerm(false)}>取消修改</button>
              </div>
            </> : <button className="btn sm" disabled={busy} onClick={() => { setTermDraft(open.registrationTerm ?? { mode: 'months', months: 12 }); setEditingTerm(true); }}>修改申请期限</button>}
          </div> : null}
          {open.lastError ? <div className="note2" style={{ color: 'var(--dang)', marginBottom: 8 }}><Icon name="alert" />{open.lastError}</div> : null}
          <h3>审核与办理</h3><div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {((canEdit && ['office','returned','active'].includes(open.status)) || (canManager && open.status === 'manager')) && <input aria-label="办理备注或退回原因" className="in" style={{ maxWidth: '100%', width: 240, height: 38 }} value={note} onChange={(e) => setNote(e.target.value)} placeholder="备注 / 原因（退回、停用必填）" />}
            {canEdit && ['office', 'returned'].includes(open.status) ? <>
              <button className="btn p sm" disabled={busy || editingTerm} onClick={() => act('办公室审核', () => request({ method: 'POST', url: `/family-cars/${open.id}/office-review`, data: { decision: 'approve', note, expectedVersion: open.dataVersion } }))}>办公室审核通过</button>
              <button className="btn sm" disabled={busy} onClick={() => act('要求补资料', () => request({ method: 'POST', url: `/family-cars/${open.id}/office-review`, data: { decision: 'reupload', note, expectedVersion: open.dataVersion } }))}>要求补资料</button>
            </> : null}
            {canManager && open.status === 'manager' ? <>
              <button className="btn p sm" disabled={busy} onClick={() => act('经理审核', () => request({ method: 'POST', url: `/family-cars/${open.id}/manager-review`, data: { decision: 'approve', note, expectedVersion: open.dataVersion } }))}>经理审核通过（按申请期限）</button>
              <button className="btn sm" disabled={busy || !note.trim()} onClick={() => act('退回办公室', () => request({ method: 'POST', url: `/family-cars/${open.id}/manager-review`, data: { decision: 'return', note, expectedVersion: open.dataVersion } }))}>退回办公室</button>
            </> : null}
            {canEdit && open.status === 'opening' && open.lastError && !open.lastError.includes('等待') ? <button className="btn sm" disabled={busy} onClick={() => act('重试', () => request({ method: 'POST', url: `/family-cars/${open.id}/retry` }))}><Icon name="refresh" size={15} />失败重试</button> : null}
            {canEdit && (open.status === 'expired' || (open.status === 'active' && open.expiringSoon)) ? <button className="btn sm" disabled={busy} onClick={() => renew(open)}>{busy ? '处理中…' : '续登一年'}</button> : null}
            {canEdit && open.status === 'active' ? <button className="btn sm d" disabled={busy || !note.trim()} onClick={() => act('停用', () => request({ method: 'POST', url: `/family-cars/${open.id}/stop`, data: { note } }))}>停用</button> : null}
          </div>
          {open.status === 'opening' && <button className="btn sm" disabled={busy} onClick={() => void detail(open.id)}>刷新开通进度</button>}
          <h3>操作记录</h3>{!open.log?.length && <p>暂无操作记录</p>}<ol className="np-log">{sortTimelineNewestFirst(open.log, l => l.at).map((l, i) => <li key={i}><time>{formatBeijingDateTime(l.at, 'MM-DD HH:mm')}</time><b>{l.userName}</b>{l.action}{l.note ? <small> · {l.note}</small> : null}</li>)}</ol>
        </section>
      </Sheet>}
      <div data-testid="family-cars-pagination" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', justifyContent: 'center', marginTop: 18 }}>
        <span className="muted">{meta ? `共 ${meta.total} 辆 · 第 ${meta.page} / ${Math.max(1, Math.ceil(meta.total / meta.pageSize))} 页` : '总数未获取'}</span>
        <button className="btn sm" disabled={!meta || meta.page <= 1} onClick={() => meta && setPaging({ kw, page: meta.page - 1, pageSize })}>上一页</button>
        <button className="btn sm" disabled={!meta || meta.page * meta.pageSize >= meta.total} onClick={() => meta && setPaging({ kw, page: meta.page + 1, pageSize })}>下一页</button>
        <label>每页 <select className="in" aria-label="每页条数" style={{ width: 'auto' }} value={pageSize} onChange={e => setPaging({ kw, page: 1, pageSize: Number(e.target.value) })}>{[20, 50, 100].map(size => <option key={size} value={size}>{size}</option>)}</select> 辆</label>
      </div>
    </>
  );
}
