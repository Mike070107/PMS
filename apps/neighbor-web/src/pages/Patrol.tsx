import { FormEvent, useEffect, useRef, useState } from 'react';
import { ApiError, request } from '@/lib/api';
import { auth } from '@/lib/auth';
import Icon, { type IconName } from '@/components/Icon';
import PatrolMap, { Coord } from '@/components/PatrolMap';
import '../styles/patrol.css';
type Point = {
  name: string;
  vertex: number;
  seconds: number;
  confirm: boolean;
  photo: boolean;
};
type Group = { id: number; name: string; members: number[] };
type Named = { id: number; name: string };
type Setup = { communities: Named[]; employees: Named[]; groups: Group[] };
type Plan = {
  name: string;
  groupNames: string[];
  rule: {
    route: Coord[];
    points: Point[];
    coverage: number;
    tolerance: number;
  };
};
type Task = {
  id: number;
  date: string;
  start: number;
  end: number;
  winner: number | null;
  plan: Plan;
};
type Run = {
  id: number;
  employeeName: string;
  createdAt: string;
  finished: string;
  segments: Coord[][];
  coverage: number;
  points: (Point & {
    first: number | null;
    last: number | null;
    dwell: number;
    status: string;
    photoEvidence?: string;
  })[];
};
type Report = { runs: Run[]; plan: Plan; task: Task };
const clock = (t: number | string | null) =>
  t ? new Date(t).toLocaleTimeString('zh-CN') : '—';
const call = <T,>(url: string, data?: unknown) =>
  request<T>({ url: '/patrol/' + url, method: data ? 'POST' : 'GET', data });
export default function Patrol() {
  const [tab, setTab] = useState('任务报告'),
    [community, setCommunity] = useState(0),
    [setup, setSetup] = useState<Setup>({
      communities: [],
      employees: [],
      groups: [],
    }),
    [tasks, setTasks] = useState<Task[]>([]),
    [taskState, setTaskState] = useState<'loading'|'ready'|'failed'>('loading'),
    [taskError, setTaskError] = useState(''),
    [taskRefresh, retryTasks] = useState(0),
    [notice, setNotice] = useState(''),
    [report, setReport] = useState<Report>(),
    [runId, setRun] = useState(0),
    [err, setErr] = useState(''),
    [loadState, setLoadState] = useState<'loading'|'ready'|'denied'|'failed'>('loading'),
    [busy, setBusy] = useState(false),
    [refresh, reload] = useState(0);
  const [selected, setSelected] = useState<number[]>([]),
    [groupName, setGroupName] = useState(''),
    [route, setRoute] = useState<Coord[]>([]),
    [points, setPoints] = useState<Point[]>([]),
    [vertex, setVertex] = useState(0),
    [drawMode, setDrawMode] = useState('延长线路'),
    [page, setPage] = useState(1),
    [size, setSize] = useState(10);
  const generation = useRef(0),
    access = auth.getAccess(),
    edit = access?.isPlatformAdmin === true || access?.pages?.patrol?.edit === true;
  useEffect(() => {
    let live = true;
    generation.current++;
    setReport(undefined);
    setErr('');
    setLoadState('loading');
    setTasks([]);
    setSetup((s) => ({ ...s, employees: [], groups: [] }));
    call<Setup>('setup?communityId=' + community)
      .then(s => {
        if (!live) return;
        setSetup(s);

        if (!community && s.communities.length)
          setCommunity(s.communities[0].id);
        else setLoadState('ready');
      })
      .catch((e) => {
        if (!live) return;
        const denied = e instanceof ApiError && e.httpStatus === 403;
        setLoadState(denied ? 'denied' : 'failed');
        setErr(denied
          ? (e.message.includes('范围') ? e.message : '请核对物业公司是否开通「地点巡检」，以及员工角色是否具备查看权限。')
          : e.message);
      });
    return () => {
      live = false;
    };
  }, [community, refresh]);
  useEffect(() => {
    if (tab !== '任务报告' || !community || loadState !== 'ready') return;
    let live = true;
    setTaskState('loading');
    setTaskError('');
    call<Task[]>('tasks?communityId=' + community).then(rows => {
      if (live) { setTasks(rows); setTaskState('ready'); }
    }).catch(e => {
      if (live) { setTaskState('failed'); setTaskError(e.message); }
    });
    return () => { live = false; };
  }, [tab, community, loadState, taskRefresh]);
  function switchProject(id: number) {
    setNotice('');
    setTaskState('loading');
    setCommunity(id);
    setSelected([]);
    setGroupName('');
    setRoute([]);
    setPoints([]);
    setPage(1);
  }
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setNotice('');
    setErr('');
    try {
      if (tab === '班组人员') {
        if (!selected.length) throw Error('请勾选在职员工');
        const draft = { communityId: community, name: groupName.trim(), members: [...selected] };
        let group: Group | undefined;
        try {
          const result = await call<{group?: Group}>('groups', draft);
          group = result.group;
        } catch (e) {
          if (!(e instanceof ApiError) || (e.code !== -1 && !e.networkFailure && (!e.httpStatus || e.httpStatus < 500))) throw e;
        }
        // An older API only confirms the write. A lost response can also follow a committed save.
        if (!group) {
          const fresh = await call<Setup>('setup?communityId=' + community).catch(() => {
            throw Error('暂时无法确认班组是否已保存。已保留填写内容，请重新读取班组后核对。');
          });
          group = fresh.groups.find(g => g.name === draft.name && g.members.length === draft.members.length &&
            draft.members.every(id => g.members.includes(id)));
          if (!group) throw Error('未读到与本次选择一致的班组。已保留填写内容，请核对后重试。');
        }
        const confirmed = group;
        setSetup(prev => ({...prev, groups: [...prev.groups.filter(g => g.id !== confirmed.id), confirmed]}));
        setNotice('班组「' + confirmed.name + '」已保存，共 ' + confirmed.members.length + ' 人。');
        setSelected([]);
        setGroupName('');
      } else {
        if (route.length < 2) throw Error('请在地图上标出起点和终点');
        await call('plans', {
          communityId: community,
          name: f.get('name'),
          date: f.get('date'),
          start: f.get('start'),
          end: f.get('end'),
          repeat: f.get('repeat'),
          groups: f.getAll('group').map(Number),
          rule: {
            route,
            points,
            tolerance: Number(f.get('tol')),
            coverage: Number(f.get('coverage')),
          },
        });
        setRoute([]);
        setPoints([]);
        setReport(undefined);
        setTaskState('loading');
        setTab('任务报告');
        setPage(1);
      }

    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function show(id: number) {
    const seq = ++generation.current;
    try {
      const r = await call<Report>('tasks/' + id + '/report');
      if (seq === generation.current) {
        setReport(r);
        setRun(r.task.winner || r.runs[0]?.id || 0);
      }
    } catch (e) {
      if (seq === generation.current) setErr((e as Error).message);
    }
  }
  const run = report?.runs.find((r) => r.id === runId);
  function changePoint(i: number, patch: Partial<Point>) {
    setPoints(points.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  }
  return (
    <main className="patrolPage">
      <div className="patrolHead">
        <span className="patrolHeroIcon" aria-hidden="true"><Icon name="shield" size={42}/></span>
        <div>
          <h1>地点巡检</h1>
          <small>按小区安排班组、规划线路，核对每班巡检结果。</small>
        </div>
        <label>
          所属小区
          <select
            value={community}
            disabled={busy || !setup.communities.length}
            onChange={(e) => switchProject(+e.target.value)}
          >
            {!setup.communities.length && <option value={0}>{loadState==='loading'?'读取中…':'暂无可选小区'}</option>}
            {setup.communities.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <nav aria-label="巡检业务">
        {(edit ? ['任务报告', '班组人员', '新建计划'] : ['任务报告']).map(
          (t) => (
            <button
              key={t}
              aria-pressed={t === tab}
              disabled={busy || loadState !== 'ready' || !community}
              onClick={() => {
                setNotice('');
                if (t !== tab) {
                  generation.current++;
                  setReport(undefined);
                  if (t === '任务报告') setTaskState('loading');
                }
                setTab(t);
                setErr('');
              }}
            >
              <span className="patrolTileIcon"><Icon name={({任务报告:'clipboard',班组人员:'users',新建计划:'flow'} as Record<string,IconName>)[t]} size={31}/></span>
              <span><b>{t}</b><small>{{任务报告:'班次、点位与缺项',班组人员:'在职员工与巡检分组',新建计划:'绘制线路与设置要求'}[t]}</small></span>
            </button>
          ),
        )}
      </nav>
      {err && (
        <p role="alert" className="patrolError">
          <Icon name={loadState==='denied'?'lock':'alert'} size={25}/> <strong>{loadState==='denied'?'无法读取地点巡检':loadState==='failed'?'读取失败':'操作未完成'}</strong> {err} <button onClick={() => reload((n) => n + 1)}>重新读取</button>
        </p>
      )}
      {loadState==='loading' && <p role="status">正在读取小区与班组…</p>}
      {notice && <p role="status" className="patrolGood">{notice}</p>}
      {loadState==='ready' && !community && <section><h2>暂无可巡检的小区</h2><p>请管理员核对员工的小区工作范围。</p></section>}
      {loadState==='ready' && !!community && tab === '任务报告' && (
        <>
          <section>
            <h2>班次任务</h2>
            {taskState==='loading' && <p role="status">正在读取班次任务…</p>}
            {taskState==='failed' && <p role="alert" className="patrolError">班次任务读取失败：{taskError} <button onClick={()=>retryTasks(n=>n+1)}>重试读取任务</button></p>}
            {taskState==='ready' && !tasks.length && <div className="patrolEmpty"><Icon name="clipboard" size={34}/><div><b>本小区暂无班次任务</b><small>{edit?'在「新建计划」设置班组、时间和巡检线路后，班次会显示在这里。':'班组发布计划后，可在这里查看巡检结果。'}</small></div></div>}
            {taskState==='ready' && tasks.slice((page - 1) * size, page * size).map((t) => (
              <div className="patrolRow" key={t.id}>
                <div>
                  <b>{t.plan.name}</b>
                  <small>
                    {t.date}　{clock(t.start)}–{clock(t.end)}　
                    {t.plan.groupNames.join('、')}
                  </small>
                </div>
                <span className={'patrolBadge '+(t.winner?'done':Date.now()>t.end?'late':'pending')}>
                  {t.winner
                    ? '已完成'
                    : Date.now() > t.end
                      ? '未完成'
                      : '待完成'}
                </span>
                <button onClick={() => show(t.id)}>查看报告</button>
              </div>
            ))}
            {taskState==='ready' && !!tasks.length && <div className="patrolTools">
              <select
                aria-label="每页条数"
                value={size}
                onChange={(e) => {
                  setSize(+e.target.value);
                  setPage(1);
                }}
              >
                {[10, 50, 100].map((n) => (
                  <option key={n} value={n}>
                    {n} 条/页
                  </option>
                ))}
              </select>
              <button disabled={page === 1} onClick={() => setPage(page - 1)}>
                上一页
              </button>
              {page}
              <button
                disabled={page * size >= tasks.length}
                onClick={() => setPage(page + 1)}
              >
                下一页
              </button>
            </div>}
          </section>
          {report && (
            <section>
              <h2>{report.plan.name} · 巡检报告</h2>
              {report.runs.length ? (
                <label>
                  执行记录
                  <select
                    value={runId}
                    onChange={(e) => setRun(+e.target.value)}
                  >
                    {report.runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.employeeName}　{clock(r.createdAt)}　
                        {r.id === report.task.winner
                          ? '班组已完成'
                          : r.finished
                            ? '已提交'
                            : '执行中'}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p>还没有人开始本班巡检。</p>
              )}
              <PatrolMap
                key={report.task.id}
                route={report.plan.rule.route}
                markers={report.plan.rule.points.map((p) => p.vertex)}
                segments={run?.segments}
              />
              <h3>
                线路覆盖 {run?.coverage || 0}% ／ 要求{' '}
                {report.plan.rule.coverage}%
              </h3>
              {run && <p>执行人 {run.employeeName}　开始 {clock(run.createdAt)}　结束 {clock(run.finished)}　合格点 {run.points.filter(p=>p.status==='已完成').length} / {run.points.length}</p>}
              {report.plan.rule.points.map((p, i) => {
                const h = run?.points[i];
                const pending = !run?.finished && Date.now() <= (tasks.find(t=>t.id===report.task.id)?.end ?? 0);
                const status = !h || h.status==='未到点' ? (pending?'待到达':'未到点') : h.status;
                return (
                  <div className="patrolRow" key={i}>
                    <div>
                      <b>
                        {i + 1}. {p.name}
                      </b>
                      <small>
                        停留 {h?.dwell || 0} / {p.seconds} 秒　到达{' '}
                        {clock(h?.first || null)}　末次 {clock(h?.last || null)}
                        　{p.photo ? '必拍' : ''} {p.confirm ? '必打卡' : ''}
                      </small>
                      {h?.photoEvidence && (
                        <details>
                          <summary>查看水印照片</summary>
                          <img
                            width="260"
                            src={h.photoEvidence}
                            alt={p.name + '现场照片'}
                          />
                        </details>
                      )}
                    </div>
                    <strong
                      className={status==='未到点'?'patrolError':status==='已完成'?'patrolGood':status==='待到达'?'':'patrolWarn'}
                    >
                      {status}</strong>
                  </div>
                );
              })}
            </section>
          )}
        </>
      )}
      {loadState==='ready' && !!community && tab === '班组人员' && (
        <form onSubmit={save}>
          <section>
            <h2>添加或调整班组</h2>
            <div className="patrolTools">
              {setup.groups.map((g) => (
                <button
                  type="button"
                  key={g.id} disabled={busy}
                  onClick={() => {
                    setGroupName(g.name);
                    setSelected(g.members);
                  }}
                >
                  {g.name} · {g.members.length}人
                </button>
              ))}
            </div>
            <label>
              班组名称
              <input
                required
                maxLength={80}
                disabled={busy} value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
              />
            </label>
            <h3>选择巡检人员</h3>
            <small>仅显示工作范围覆盖本管理处（含全部管理处），且已开通员工 App 登录、巡检查看和执行权限的在职员工。</small>
            {!setup.employees.length && <p>当前管理处暂无符合条件的巡检人员。</p>}
            <div className="patrolTools">
              {setup.employees.map((p) => (
                <label key={p.id}>
                  <input
                    type="checkbox"
                    disabled={busy} checked={selected.includes(p.id)}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? [...selected, p.id]
                          : selected.filter((i) => i !== p.id),
                      )
                    }
                  />
                  {p.name}
                </label>
              ))}
            </div>
            <button disabled={!community || busy}>{busy ? '正在保存班组…' : '保存班组'}</button>
          </section>
        </form>
      )}
      {loadState==='ready' && !!community && tab === '新建计划' && (
        <form onSubmit={save} key={community}>
          <section>
            <h2>排班安排</h2>
            <div className="patrolFields">
              <label>
                计划名称
                <input name="name" maxLength={100} required />
              </label>
              <label>
                首次日期
                <input name="date" type="date" required />
              </label>
              <label>
                开始
                <input name="start" type="time" defaultValue="19:00" required />
              </label>
              <label>
                截止
                <input name="end" type="time" defaultValue="20:00" required />
              </label>
              <label>
                重复
                <select name="repeat">
                  {['单次', '每天', '工作日'].map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </label>
            </div>
            <h3>执行班组</h3>
            <div className="patrolTools">
              {setup.groups.length
                ? setup.groups.map((g) => (
                    <label key={g.id}>
                      <input type="checkbox" name="group" value={g.id} />
                      {g.name}
                    </label>
                  ))
                : '请先添加本小区的巡检班组。'}
            </div>
            <small>任一成员独立完成即完成本班任务。</small>
          </section>
          <section>
            <h2>绘制线路与任务点</h2>
            <p>拖动地图找到小区，滚动鼠标滚轮缩放。依次点击起点、转弯处和终点，查看线路总长。</p>
            <PatrolMap
              route={route}
              markers={points.map((p) => p.vertex)}
              onPick={(p) => {
                if (route.length && drawMode === '移动所选折点') {
                  setRoute(route.map((v, i) => (i === vertex ? p : v)));
                  return;
                }
                if (route.length && drawMode === '在所选折点后插入') {
                  const next = vertex + 1;
                  setRoute([...route.slice(0, next), p, ...route.slice(next)]);
                  setPoints(
                    points.map((pt) =>
                      pt.vertex >= next ? { ...pt, vertex: pt.vertex + 1 } : pt,
                    ),
                  );
                  setVertex(next);
                  return;
                }
                setVertex(route.length);
                setRoute([...route, p]);
              }}
            />
            <div className="patrolTools">
              <button
                type="button"
                disabled={!route.length}
                onClick={() => {
                  setRoute(route.slice(0, -1));
                  setPoints(points.filter((p) => p.vertex < route.length - 1));
                  setVertex(Math.max(0, route.length - 2));
                }}
              >
                撤销末点
              </button>
              <label>
                地图操作
                <select
                  value={drawMode}
                  onChange={(e) => setDrawMode(e.target.value)}
                >
                  {['延长线路', '移动所选折点', '在所选折点后插入'].map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </label>
              <label>
                选择折点
                <select
                  value={vertex}
                  onChange={(e) => setVertex(+e.target.value)}
                >
                  {route.map((_, i) => (
                    <option key={i} value={i}>
                      {i + 1}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                disabled={
                  !route.length || points.some((p) => p.vertex === vertex)
                }
                onClick={() =>
                  setPoints(
                    [
                      ...points,
                      {
                        vertex,
                        name: '',
                        seconds: 0,
                        photo: false,
                        confirm: false,
                      },
                    ].sort((a, b) => a.vertex - b.vertex),
                  )
                }
              >
                设为任务点
              </button>
            </div>
            <div className="patrolFields">
              <label>
                允许偏离（米）
                <input
                  name="tol"
                  type="number"
                  defaultValue={20}
                  min="3"
                  max="100"
                  required
                />
              </label>
              <label>
                最低覆盖率（%）
                <input
                  name="coverage"
                  type="number"
                  defaultValue={90}
                  min="1"
                  max="100"
                  required
                />
              </label>
            </div>
            {points.map((p, i) => (
              <div key={p.vertex} className="patrolRow">
                <label>
                  {i + 1}. 点位名称
                  <input
                    required
                    maxLength={80}
                    value={p.name}
                    onChange={(e) => changePoint(i, { name: e.target.value })}
                  />
                </label>
                <label>
                  停留秒数
                  <input
                    type="number"
                    min="0"
                    max="3600"
                    required
                    value={p.seconds}
                    onChange={(e) =>
                      changePoint(i, { seconds: +e.target.value })
                    }
                  />
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={p.confirm}
                    onChange={(e) =>
                      changePoint(i, { confirm: e.target.checked })
                    }
                  />
                  必打卡
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={p.photo}
                    onChange={(e) =>
                      changePoint(i, { photo: e.target.checked })
                    }
                  />
                  必拍水印照片
                </label>
                <button
                  type="button"
                  onClick={() => setPoints(points.filter((_, j) => i !== j))}
                >
                  移除
                </button>
              </div>
            ))}
          </section>
          <button className="patrolPrimary" disabled={busy || !community}>
            {busy ? '发布中…' : '发布巡检计划'}
          </button>
        </form>
      )}
    </main>
  );
}
