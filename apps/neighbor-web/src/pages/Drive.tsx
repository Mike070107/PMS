import { useEffect, useRef, useState } from 'react';
import { auth, useSession } from '@/lib/auth';
import { apiBaseURL } from '@/lib/api-base';
import Icon from '@/components/Icon';
import './drive.css';

type Entry = { id: string; name: string; size: number; time: number };
type Inventory = { files: Entry[]; used: number; limit: number };
const MB = 1024 ** 2;
function size(n: number) {
  return n < 1024 ? n + ' B' : n < MB ? (n / 1024).toFixed(1) + ' KB' : (n / MB).toFixed(2) + ' MB';
}

export default function Drive() {
  const session = useSession();
  return <Files key={session.generation + ':' + auth.getActingTenant()?.id} />;
}

function Files() {
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [data, setData] = useState<Inventory>();
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [drag, setDrag] = useState(false);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [count, setCount] = useState(10);

  async function run(label: string, action?: (request: (path?: string, init?: RequestInit) => Promise<Response>) => Promise<string>) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const identity = auth.captureIdentity();
    const tenant = auth.getActingTenant();
    setBusy(label); setError(''); setNotice('');
    async function request(path = '', init?: RequestInit) {
      if (!auth.isCurrent(identity)) throw Error('登录状态已改变，请刷新');
      const response = await fetch(apiBaseURL + '/drive' + path, {
        ...init, cache: 'no-store',
        headers: { Authorization: 'Bearer ' + identity.token, 'x-client-source': 'admin-web',
          ...(tenant ? { 'x-acting-tenant-id': String(tenant.id) } : {}) },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw Error(response.status === 413 ? '单文件不能超过 50 MB' :
          response.status === 401 ? '请重新登录' : response.status >= 500 ? '存储服务暂时不可用' : body?.message || '请求失败');
      }
      return response;
    }
    let stage = label;
    try {
      if (action) {
        setNotice(await action(request));
        if (label === '下载') return;
      }
      stage = '刷新列表';
      setBusy(stage);
      setData(await (await request()).json());
    } catch (e) {
      if (pending.current !== controller) return;
      const reason = controller.signal.aborted ? '已取消' : e instanceof Error ? e.message : '请求失败';
      setError(stage + '未完成，' + reason + '。请刷新核对后再试。');
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(''); }
    }
  }

  useEffect(() => {
    void run('加载');
    return () => { pending.current?.abort(); pending.current = null; };
  }, []);

  function upload(files: File[]) {
    if (!files.length || !data) return;
    void run('上传', async request => {
      let remaining = data.limit - data.used;
      let done = 0;
      const failures: string[] = [];
      setPage(1); setQuery('');
      for (const file of files) {
        setBusy('正在上传 ' + (done + failures.length + 1) + '/' + files.length + ' · ' + file.name);
        if (!file.size || file.size > 50 * MB || file.size > remaining) {
          failures.push(file.name + (!file.size ? ' 为空文件' : file.size > 50 * MB ? ' 超过 50 MB' : ' 空间不足'));
          continue;
        }
        const body = new FormData();
        body.append('file', file);
        try {
          await request('', { method: 'POST', body });
          remaining -= file.size;
          done++;
          setNotice('已上传 ' + done + ' 个文件');
        } catch (e) {
          throw Error(file.name + ' · ' + (e instanceof Error ? e.message : '上传失败'));
        }
      }
      if (failures.length) setError('未上传 · ' + failures.join('、'));
      return '已上传 ' + done + ' 个文件';
    });
  }

  function download(file: Entry) {
    void run('下载', async request => {
      const blob = await (await request('/' + file.id)).blob();
      if (blob.size !== file.size) throw Error('下载内容不完整');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = file.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      return '已交给浏览器下载 · ' + file.name;
    });
  }

  function remove(file: Entry) {
    if (window.confirm('永久删除“' + file.name + '”？删除后无法恢复。')) {
      void run('删除', async request => {
        await request('/' + file.id, { method: 'DELETE' });
        return '已删除 · ' + file.name;
      });
    }
  }

  const files = data?.files.filter(f => f.name.toLowerCase().includes(query.trim().toLowerCase())) ?? [];
  const pages = Math.max(1, Math.ceil(files.length / count));
  const current = Math.min(page, pages);
  return <section className="myDrive">
    <header><h1>我的网盘</h1><span>仅自己可见</span>
      <button className="btn" disabled={!!busy} onClick={() => run('刷新列表')}>刷新</button>
    </header>
    <div className="driveBox">
      <div className="driveSpace">
        <strong>{data ? size(data.used) : '—'} / 1 GB</strong>
        <progress aria-label="已用空间" value={data?.used ?? 0} max={data?.limit ?? 1} />
        <span>剩余 {data ? size(data.limit - data.used) : '—'}</span>
      </div>
      <input hidden ref={input} type="file" multiple aria-label="选择文件" onChange={e => {
        upload(Array.from(e.target.files ?? [])); e.target.value = '';
      }}/>
      <button className={'driveDrop' + (drag ? ' dragging' : '')} aria-disabled={!data || !!busy}
        onClick={() => data && !busy && input.current?.click()}
        onDragOver={e => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
        onDrop={e => { e.preventDefault(); setDrag(false); upload(Array.from(e.dataTransfer.files)); }}
        onPaste={e => { if (e.clipboardData.files.length) { e.preventDefault(); upload(Array.from(e.clipboardData.files)); } }}>
        <b><Icon name="plus" />上传文件</b>
        <span>点击或拖入文件，也可聚焦此处粘贴<br/>支持多选，单个文件不超过 50 MB</span>
      </button>
      <div role="status">{busy || notice}{busy && <button className="btn" onClick={() => pending.current?.abort()}>取消</button>}</div>
      {error && <div role="alert">{notice && busy ? notice + ' · ' : ''}{error}</div>}
      <div className="driveTools"><strong>文件列表 · {files.length}</strong>
        <input type="search" aria-label="搜索文件名" placeholder="搜索文件名" value={query} onChange={e => { setQuery(e.target.value); setPage(1); }}/>
      </div>
      {data && !files.length && <p>{query ? '没有匹配的文件' : '网盘还是空的，上传后可在这里下载。'}</p>}
      {files.slice((current - 1) * count, current * count).map(f => <div className="driveRow" key={f.id}>
        <Icon name="file" size={22}/>
        <div><strong>{f.name}</strong><small>{size(f.size)} · {new Date(f.time).toLocaleString('zh-CN', { hour12: false })}</small></div>
        <button className="btn" disabled={!!busy} onClick={() => download(f)}><Icon name="download"/>下载</button>
        <button className="btn" disabled={!!busy} onClick={() => remove(f)}>删除</button>
      </div>)}
      {(files.length > 10 || count !== 10) && <footer>
        <select aria-label="每页条数" value={count} onChange={e => { setCount(Number(e.target.value)); setPage(1); }}>
          {[10,50,100].map(n => <option key={n} value={n}>{n} 条/页</option>)}
        </select>
        <button className="btn" disabled={current === 1} onClick={() => setPage(current - 1)}>上一页</button>
        {current}/{pages}
        <button className="btn" disabled={current === pages} onClick={() => setPage(current + 1)}>下一页</button>
      </footer>}
    </div>
  </section>;
}
