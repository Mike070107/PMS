import { RegistrationRenewal, checkRegistration } from './registrationCheck';
import { useContext, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import Icon from '@/components/Icon';
import { can } from '@/lib/perm';
import { request } from '@pms/api-client';
import type { Intake } from './NewPlateCard';

export function isExistingPlateMessage(message: string) {
  return message.startsWith('此车牌在系统中已存在，不能重复新增。') || message.startsWith('该车牌已有登记，') ||
    message.startsWith('该车牌已有车辆档案，') ||
    message.startsWith('该车牌已有不兼容的登记，');
}

export function ReleaseReversedRegistration({ intakeId, onReleased }: { intakeId: number; onReleased: (row: Intake) => void }) {
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const release = async () => {
    setError(''); setBusy(true);
    try {
      const row = await request<Intake>({ method: 'POST', url: `/vehicle-intakes/${intakeId}/release-reversed`, data: { parkingChecked: checked } });
      onReleased(row);
    } catch (e) {
      setError(e instanceof Error ? e.message : '处理登记失败，请重试');
    } finally { setBusy(false); }
  };
  return <div style={{ marginTop: 8 }}>
    <label><input type="checkbox" checked={checked} disabled={busy} onChange={e => setChecked(e.target.checked)} /> 已核对原车库，确认该车牌未入库</label>
    <div style={{ marginTop: 8 }}><button type="button" className="btn" disabled={!checked || busy} onClick={() => void release()}>{busy ? '处理中…' : '解除原登记占用'}</button></div>
    {error && <p role="alert">{error}</p>}
  </div>;
}

export default function ExistingPlateNotice({ plate, intake, message, onVoided }: { plate: string; intake: Intake; message: string; onVoided: (row: Intake) => void }) {
  const renew = useContext(RegistrationRenewal);
  const [original, setOriginal] = useState<Intake | null>(null);
  const [released, setReleased] = useState(false);
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pendingVoid = intake.duplicatePlate === plate || message.includes('本次重复登记将在1小时后自动作废');
  const voidOnLookup = async () => {
    if (!pendingVoid) return true;
    if (busy) return false;
    setBusy(true); setError('');
    try {
      const row = await request<Intake>({ method: 'POST', url: `/vehicle-intakes/${intake.id}/void-duplicate`, data: { plate } });
      onVoided(row);
      return true;
    } catch (e) { setError(e instanceof Error ? e.message : '作废失败，请重新查询以重试'); }
    finally { setBusy(false); }
  };
  // 有现场档案才自动续费。仅有未完成登记时保留继续原登记和红冲处理入口。
  useEffect(() => {
    if (!renew || intake.kind !== 'paid' || intake.transaction || !plate) return;
    let cancelled = false;
    void checkRegistration(plate, () => cancelled).then(async result => {
      if (!cancelled && result?.exists && await voidOnLookup()) renew(plate);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [renew, intake.id, intake.kind, intake.transaction, plate, pendingVoid]);
  const resume = async () => {
    if (!original || busy) return;
    setBusy(true); setError('');
    try {
      const row = await request<{ id: number }>({ method: 'POST', url: `/vehicle-intakes/${intake.id}/resume-original/${original.id}`, data: { plate } });
      navigate(`/${original.kind === 'paid' ? 'cashier' : 'plates'}?intakeId=${row.id}`);
    } catch (e) { setError(e instanceof Error ? e.message : '继续原登记失败'); }
    finally { setBusy(false); }
  };
  const key = encodeURIComponent(plate);
  useEffect(() => {
    setOriginal(null); setError('');
    if (message.startsWith('该车牌已有车辆档案，') || (intake.houseId == null && intake.shopBuildingId == null)) return;
    let active = true;
    const property = intake.shopBuildingId != null ? { shopBuildingId: intake.shopBuildingId } : { houseId: intake.houseId! };
    const normalize = (value: string) => value.replace(/[\s·.．・]/g, '').toUpperCase();
    void request<Intake[]>({ url: '/vehicle-intakes', query: { ...property, q: plate } }).then(rows => {
      if (active) setOriginal(rows.find(row => row.id !== intake.id && row.status !== 'void' && normalize(row.plate) === normalize(plate)
        && row.houseId === intake.houseId && (row.shopBuildingId ?? null) === (intake.shopBuildingId ?? null)) ?? null);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [plate, intake.id, intake.houseId, intake.shopBuildingId, message]);
  if (released) return <div className="note2 existing-plate-notice" role="status">原登记已解除占用，原资料和流水已保留。请重新保存本次资料。</div>;
  return <div className="note2 existing-plate-notice" role="status">
    <Icon name="alert" />
    <div>
      <div>车牌{plate}在系统中已存在，不能重复新增。</div>
      {pendingVoid && <div>点击查询后将作废本次新增登记；未点击时，系统会在提示满 1 小时后自动作废。</div>}
      {original?.canReleaseReversed && <div>原收款已红冲。核实原车库未入库后，可解除原登记占用，再保存本次资料。</div>}
      <div className="existing-plate-actions">
        <Link className="btn" to={`/vehicles?plate=${key}`} target="_blank" rel="noopener noreferrer" onClick={() => void voidOnLookup()} onAuxClick={e => { if (e.button === 1) void voidOnLookup(); }}>去车辆管理查询{plate}</Link>
        {intake.untouchedDraft && original?.kind === intake.kind && !original.familyCarId &&
          (original.status !== 'approved' || (original.kind === 'paid' && !original.transaction)) &&
          <button type="button" className="btn p" disabled={busy} onClick={() => void resume()}>继续原登记并撤销本张空单</button>}
        {original && <Link className="btn" to={`/plates?intakeId=${original.id}`}>查看原登记</Link>}
        {renew && intake.kind === 'paid' && !intake.transaction && !original?.canReleaseReversed
          ? <button type="button" className="btn p" disabled={busy} onClick={async () => { if (await voidOnLookup()) renew(plate); }}>转到 {plate} 续期收费</button>
          : !original?.canReleaseReversed && <Link className="btn" to={`/cashier?renewPlate=${key}`}>按原车续费</Link>}
        <Link className="btn" to={`/records?q=${key}`}>查看收款流水</Link>
      </div>
      {error && <p role="alert">{error}</p>}
      {original?.canReleaseReversed && can('business', 'edit') && <ReleaseReversedRegistration intakeId={original.id} onReleased={() => setReleased(true)} />}
    </div>
  </div>;
}
