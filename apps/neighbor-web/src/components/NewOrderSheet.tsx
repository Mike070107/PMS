import { useEffect, useRef, useState } from 'react';
import { DEFAULT_LOCATION_SUGGESTIONS, classifyRepairType, isVideoUrl } from '@pms/shared-types';
import { repairs } from '@pms/api-client';
import { Btn, ErrorNote, Field, Sheet, toast } from '@/components/ui';
import Icon from '@/components/Icon';
import HousePicker, { type PickedHouse } from '@/components/HousePicker';
import type { PickedAddress } from '@/components/HouseAddressPicker';
import PhotoField, { type PhotoUploadStatus } from '@/components/PhotoField';
import { useSession } from '@/lib/auth';
import { useAddressTree } from '@/lib/address-tree';
import LocationSuggestions from '@/components/LocationSuggestions';
import { locationOptions, normalizeLocation } from '@/lib/repair-location-options';
import './NewOrderSheet.css';

/**
 * 登记报修：设计稿把它做成「右侧面板一页填完」。
 *
 * 地址是一个输入框：直接打 228/6/502 联想，或点选 小区 → 楼栋 → 室号，
 * 选中后自动带出业主姓名和电话；楼栋下直接选择公共区域，不借用住户。
 */
/** 收银台已经选定住户时，带着这户直接开报修（不用再选一次房号） */
export interface RepairPrefill {
  communityId: number | null;
  draftHouseId?: number;
  /** 完整地址：枫桦景苑二期 228弄3号502室 */
  addressText: string;
  contactName?: string | null;
  contactPhone?: string | null;
}

export default function NewOrderSheet({
  open, onClose, onCreated, initialHouse,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (workOrderId: number) => void;
  /** 传了就带着这户开报修：地址固定显示，可点「改地址」切回选房 */
  initialHouse?: RepairPrefill | null;
}) {
  const { communities, error: treeErr } = useAddressTree();
  const [publicArea, setPublicArea] = useState<PickedAddress | null>(null);
  const [nameEdited, setNameEdited] = useState(false);
  const [phoneEdited, setPhoneEdited] = useState(false);
  const [picked, setPicked] = useState<PickedHouse | null>(null);
  const [spot, setSpot] = useState('');
  const [pickerRevision, setPickerRevision] = useState(0);

  const [contactName, setContactName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [repairType, setRepairType] = useState('');
  const [content, setContent] = useState('');
  const [urgent, setUrgent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [photos, setPhotos] = useState<string[]>([]);
  const [photoStatus, setPhotoStatus] = useState<PhotoUploadStatus>({ uploading: false, failedCount: 0 });
  const [err, setErr] = useState('');
  /** 带户进来时锁定地址；点「改地址」解锁回到选房 */
  const [fixed, setFixed] = useState<RepairPrefill | null>(null);
  const [learnedLocations, setLearnedLocations] = useState<unknown>([]);
  const [locationError, setLocationError] = useState(false);
  const selectedCommunityId = fixed?.communityId ?? picked?.communityId ?? publicArea?.communityId;
  const locations = locationOptions(DEFAULT_LOCATION_SUGGESTIONS, learnedLocations);
  useEffect(() => {
    let active = true;
    setLearnedLocations([]); setLocationError(false);
    if (open && selectedCommunityId) {
      repairs.locationSuggestions(selectedCommunityId).then(result => {
        if (!active) return;
        if (!result || !Array.isArray(result.items)) throw new Error('常用位置响应无效');
        setLearnedLocations(result.items);
      }).catch(() => { if (active) setLocationError(true); });
    }
    return () => { active = false; };
  }, [open, selectedCommunityId]);

  const [view, setView] = useState<'edit' | 'type' | 'review' | 'preview' | 'clear'>('edit');
  const [previewUrl, setPreviewUrl] = useState('');
  const [types, setTypes] = useState<repairs.PublicRepairType[]>([]);
  const [typeState, setTypeState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [retry, setRetry] = useState(0);
  const [invalid, setInvalid] = useState({ place: false, content: false });
  const form = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const session = useSession();
  const key = JSON.stringify([session.generation, session.user?.id, session.actingTenant?.id, session.actingOffice?.id,
    initialHouse?.communityId, initialHouse?.draftHouseId ?? initialHouse?.addressText ?? 'dispatch']);
  const snapshot = () => ({fixed, picked, publicArea, spot, nameEdited, phoneEdited, contactName, contactPhone, content, repairType, urgent, photos});
  // 仅当前页面内存持有草稿，退出页面即释放，不将住户资料写入浏览器存储。
  const drafts = useRef(new Map<string, ReturnType<typeof snapshot>>());
  const current = useRef(key);
  useEffect(() => {
    if (!open || !form.current) return;
    const drawer = form.current.closest<HTMLElement>('.sheet');
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    drawer?.querySelector<HTMLElement>('.x')?.focus({ preventScroll: true });
    const trap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || !drawer) return;
      const nodes = Array.from(drawer.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea, summary, [tabindex="0"]'))
        .filter(el => el.getClientRects().length && el.tabIndex >= 0);
      if (!nodes.length) return;
      const first = nodes[0], last = nodes[nodes.length - 1];
      if (!drawer.contains(document.activeElement) || document.activeElement === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener('keydown', trap);
    return () => {
      document.removeEventListener('keydown', trap);
      document.body.style.overflow = overflow;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);

  const reset = (saved?: ReturnType<typeof snapshot>) => {
    setPickerRevision(value => value + 1);
    setFixed(saved ? saved.fixed : initialHouse ?? null);
    setPicked(saved?.picked ?? null); setPublicArea(saved?.publicArea ?? null); setSpot(saved?.spot ?? '');
    setNameEdited(saved?.nameEdited ?? false); setPhoneEdited(saved?.phoneEdited ?? false);
    setContactName(saved?.contactName ?? initialHouse?.contactName ?? '');
    setContactPhone(saved?.contactPhone ?? initialHouse?.contactPhone ?? '');
    setContent(saved?.content ?? ''); setRepairType(saved?.repairType ?? ''); setUrgent(saved?.urgent ?? false);
    setPhotos(saved?.photos ?? []); setPhotoStatus({ uploading: false, failedCount: 0 });
    setInvalid({ place: false, content: false }); setErr(''); setView('edit');
  };
  useEffect(() => {
    if (!open) return;
    current.current = key;
    reset(drafts.current.get(key));
  }, [open, key]);
  useEffect(() => {
    let live = true;
    if (!open) return;
    setTypes([]); setTypeState('loading');
    repairs.types(selectedCommunityId ?? undefined).then(rows => {
      if (!live) return;
      setTypes(rows); setTypeState('ready');
      setRepairType(old => rows.some(r => r.repairType === old) ? old : '');
    }).catch(() => { if (live) setTypeState('failed'); });
    return () => { live = false; };
  }, [open, selectedCommunityId, retry]);
  const manual = types.find(t => t.repairType === repairType);
  const suggestion = manual ?? classifyRepairType(content, types);
  const blocked = busy || photoStatus.uploading || photoStatus.failedCount > 0 || (!!repairType && !manual);
  function navigate(next: typeof view) {
    if (busy) return;
    if (next !== 'edit') opener.current = document.activeElement as HTMLElement;
    setView(next); setErr('');
    requestAnimationFrame(() => {
      if (next === 'edit') opener.current?.focus({preventScroll:true});
      else form.current?.querySelector<HTMLElement>('.order-subpage h3')?.focus();
    });
  }
  function close() {
    if (view !== 'edit') return navigate('edit');
    if (busy || photoStatus.uploading) return toast('正在提交或上传，请稍候');
    if (photoStatus.failedCount) return toast('请先重试上传或放弃失败附件');
    drafts.current.set(current.current, snapshot());
    onClose();
  }
  function review() {
    if (blocked) return;
    const place = !selectedCommunityId;
    const missing = !content.trim();
    setInvalid({ place, content: missing });
    if (place || missing) {
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>(place ? '.hp input, .fixed-addr button' : 'textarea')?.focus());
      return;
    }
    navigate('review');
  }

  const fullAddress = fixed
      ? [fixed.addressText, spot.trim()].filter(Boolean).join(' ')
      : [picked?.text ?? publicArea?.fullText, spot.trim()].filter(Boolean).join(' ');

  const fillContact = (name = '', phone = '') => {
      if (!nameEdited) setContactName(name);
      if (!phoneEdited) setContactPhone(phone);
    };
    const clearAddress = () => {
      setPicked(null); setPublicArea(null); setSpot(''); fillContact();
    };

    const submit = async () => {
      if (busy || (repairType && !manual)) return;
      if (photoStatus.uploading) { setErr('照片正在上传，请稍候再提交'); return; }
      if (photoStatus.failedCount) { setErr('请先重试上传或放弃失败照片'); return; }
      if (!fixed && !picked && !publicArea) { setErr('请选择房号，或选择小区/楼栋公共区域'); return; }
      const communityId = fixed?.communityId ?? picked?.communityId ?? publicArea?.communityId;
      if (!communityId) { setErr('所选地址缺少小区，请重新选择'); return; }

    if (!content.trim()) { setErr('请填写问题描述'); return; }
    setBusy(true);
    setErr('');
    try {
      const r = await repairs.create({
        communityId,
        buildingId: picked?.buildingId ?? publicArea?.buildingId,
        houseId: picked?.houseId,
        attachments: photos,
        addressText: fullAddress,
        locationText: normalizeLocation(spot) || undefined,
        contactName: contactName.trim() || undefined,
        contactPhone: contactPhone.trim() || undefined,
        repairType: manual?.repairType || undefined,
        content: content.trim(),
        urgent,
      });
      drafts.current.delete(key);
      reset();
      onCreated(r.workOrder.id);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '提交失败');
    } finally {
      setBusy(false);
    }
  };

  const typeLabel = suggestion?.label || (typeState === 'loading' ? '正在加载类型…' : '提交时自动识别');
  const title = {edit:'登记报修', type:'选择报修类型', review:'核对报修信息', preview:'现场附件', clear:'清空本次登记'}[view];
  return (
    <Sheet open={open} width={660} onClose={close} title={title}
      subtitle={initialHouse ? '收银台 · ' + (fixed ? '已带入当前住户信息' : '已更改报修地址') : '工单调度 · 核对位置和故障后提交'}>
      <div ref={form} className="new-order-form">
        <div className="order-scroll" hidden={view !== 'edit'} onKeyDown={e => {
          if (e.key !== 'Escape') return;
          const target = e.target as HTMLElement;
          if (target.closest('.hp')?.querySelector('[aria-expanded=true]')) e.stopPropagation();
          const menu = target.closest('details[open]');
          if (menu instanceof HTMLDetailsElement) { e.stopPropagation(); menu.open = false; menu.querySelector('summary')?.focus(); }
        }}>
          {treeErr && !fixed ? <ErrorNote>{treeErr}</ErrorNote> : null}
          <section className="new-order-section">
            <h3><span>01</span>报修位置<small>可选公共区域</small></h3>
            <div role="group" aria-label="报修位置" aria-invalid={invalid.place} aria-describedby="order-place-error">
        <Field label="报修位置 *">
          {fixed ? (
            <div className="fixed-addr">
              <Icon name="home" size={18} />
              <b>{fixed.addressText}</b>
              <button type="button" className="btn g sm" onClick={() => { setFixed(null); clearAddress(); setRepairType(''); }}>改地址</button>
            </div>
          ) : (
            <>
              <HousePicker
                communities={communities}
                value={picked}
                publicValue={publicArea}
                selectionRevision={pickerRevision}
                allowPublicArea
                disabled={busy}
                placeholder="选小区公区，或选楼栋、室号/公区"
                onPick={(p) => {
                  if (selectedCommunityId !== p.communityId) setRepairType('');
                  if (publicArea || (picked && picked.houseId !== p.houseId)) setSpot('');
                  setInvalid(old => ({ ...old, place: false })); setPublicArea(null); setPicked(p);
                  fillContact(p.ownerName ?? '', p.ownerPhone ?? '');
                }}
                onPublicPick={(p) => {
                  if (selectedCommunityId !== p.communityId) setRepairType('');
                  setInvalid(old => ({ ...old, place: false })); setPicked(null); setPublicArea(p); setSpot(''); fillContact();
                }}
                onIncomplete={clearAddress}
                onClear={clearAddress}
              />
            </>
          )}
        </Field>
              <div id="order-place-error" role="alert">{invalid.place && '请选择房号，或选择小区 / 楼栋公共区域'}</div>
            </div>
            <div className="order-spot">
              <Field label="具体位置">
                <input className="in" aria-label="具体位置" maxLength={60} value={spot}
                  onChange={e => setSpot(e.target.value)} placeholder="选填，如大门、厨房" />
              </Field>
              <LocationSuggestions options={locations} value={spot} onSelect={setSpot} disabled={busy} />
            </div>
            {locationError && <div className="muted" role="status">常用位置未能加载，可手动填写。</div>}
          </section>
          <section className="new-order-section">
            <h3><span>02</span>报修问题<small>描述设备和故障</small></h3>
            <Field label="问题描述 *">
              <textarea className="in" aria-label="问题描述" aria-invalid={invalid.content} aria-describedby="order-content-error"
                rows={2} value={content} onChange={e => {
                  setContent(e.target.value);
                  if (e.target.value.trim()) setInvalid(old => ({ ...old, content: false }));
                }} placeholder="例如，大门闭门器坏了，关门时有撞击声" />
              <div id="order-content-error" role="alert">{invalid.content && '请填写问题描述'}</div>
            </Field>
            <Field label="报修类型">
              <button type="button" className={'order-type' + (suggestion ? ' matched' : '')} onClick={() => navigate('type')}>
                <Icon name={suggestion ? 'check' : 'wrench'} /><b>{typeLabel}</b>
                <small>{manual ? '已手动选择' : suggestion ? '根据问题描述自动识别' : typeState === 'failed' ? '类型加载失败，点此重试' : '未识别时由办公室核对'}</small>
                <span>调整</span><Icon name="chev" size={15}/>
              </button>
            </Field>
            <Field label="紧急程度">
              <div className="seg">
                <button type="button" aria-pressed={!urgent} className={!urgent ? 'on' : ''} onClick={() => setUrgent(false)}>普通</button>
                <button type="button" aria-pressed={urgent} className={urgent ? 'on' : ''} onClick={() => setUrgent(true)}>紧急 · 2 小时内</button>
              </div>
            </Field>
            <Field label="现场照片 / 视频（选填）">
              <PhotoField accept="image/*,video/*" max={7} size={96} key={pickerRevision} value={photos} onChange={setPhotos}
                disabled={busy || view !== 'edit'} onStatusChange={setPhotoStatus} onPreviewMedia={url => { setPreviewUrl(url); navigate('preview'); }} />
              <div className="muted" role="status">{photoStatus.uploading ? '附件上传中…' : photoStatus.failedCount ? '附件上传失败，附件上传失败，请重试或放弃失败的附件。' : '支持点击、拖放和 Ctrl+V 粘贴，最多 6 张照片和 1 段视频。'}</div>
            </Field>
          </section>
          <section className="new-order-section">
            <h3><span>03</span>联系信息<small>选填</small></h3>
      <div className="new-order-contact">
        <Field label="联系人">
          <input className="in" aria-label="联系人" autoComplete="name" value={contactName}
            onChange={(e) => { setNameEdited(true); setContactName(e.target.value); }} />
        </Field>
        <Field label="手机号">
          <input className="in" aria-label="手机号" type="tel" autoComplete="tel" value={contactPhone}
            onChange={(e) => { setPhoneEdited(true); setContactPhone(e.target.value); }} />
        </Field>
      </div>

          </section>
        </div>
        {view !== 'edit' && <div className="order-scroll order-subpage">
          <h3 tabIndex={-1}>{view === 'type' ? content || '按故障设备选择类型' : view === 'review' ? '请确认以下信息' : view === 'clear' ? '已填内容和附件将从草稿中移除，是否继续？' : '附件预览'}</h3>
          {view === 'type' && <>
            {typeState === 'loading' && <p role="status">加载中…</p>}
            {typeState === 'failed' && <button className="btn" onClick={() => setRetry(v => v + 1)}>类型加载失败，重试</button>}
            {typeState === 'ready' && !types.length && <p>该小区暂无可选类型，可返回登记并由办公室核对。</p>}
            {types.map(t => <button key={t.repairType} className="order-choice" aria-pressed={suggestion?.repairType === t.repairType}
              onClick={() => { setRepairType(t.repairType); navigate('edit'); }}>
              <Icon name="wrench" /><span>{t.label}<small>{(t.configuredKeywords?.length ? t.configuredKeywords : t.keywords)?.slice(0, 4).join('、')}</small></span>
              {suggestion?.repairType === t.repairType && <Icon name="check"/>}
            </button>)}
          </>}
          {view === 'review' && <dl>{[['报修位置',fullAddress],['问题描述',content],['报修类型',typeLabel],['紧急程度',urgent ? '紧急 · 2 小时内' : '普通'],['联系信息',[contactName,contactPhone].filter(Boolean).join(' · ') || '未填写'],['现场附件',photos.length + ' 个']].map(([label,value]) =>
            <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
          {view === 'preview' && (isVideoUrl(previewUrl) ? <video src={previewUrl} controls playsInline/> : <img src={previewUrl} alt="现场附件"/>)}
        </div>}
        {err && <ErrorNote>{err}</ErrorNote>}
        <footer className="order-footer">
          {view === 'edit' ? <>
            <small>关闭后本页保留草稿</small>
            <Btn kind="g" disabled={busy || photoStatus.uploading} onClick={() => navigate('clear')}>清空</Btn>
            <button type="button" className="btn p" disabled={blocked} onClick={review}>核对并提交</button>
          </> : <>
            <button type="button" className="btn" disabled={busy} onClick={() => navigate('edit')}>返回修改</button>
            {view === 'clear' && <button className="btn p" onClick={() => { drafts.current.delete(key); reset(); toast('已清空'); }}>确认清空</button>}
            {view === 'type' && <button className="btn p" onClick={() => { setRepairType(''); navigate('edit'); }}>恢复自动识别</button>}
            {view === 'review' && <button type="button" className="btn p" disabled={blocked} onClick={() => void submit()}>{busy ? '提交中…' : '提交报修'}</button>}
          </>}
        </footer>
      </div>
    </Sheet>
  );
}
