import { useCallback, useEffect, useRef, useState } from 'react';
import { gcj02ToWgs84 } from '@pms/shared-types';
import PatrolAmap, { wujing } from './PatrolAmap';
import { request } from '@/lib/api';
export type Coord = { lat: number; lng: number };
const tile = 256;
function world(p: Coord, z: number) {
  const size = tile * 2 ** z,
    lat = (p.lat * Math.PI) / 180;
  return [
    ((p.lng + 180) / 360) * size,
    ((1 - Math.asinh(Math.tan(lat)) / Math.PI) / 2) * size,
  ];
}
function coord(x: number, y: number, z: number): Coord {
  const size = tile * 2 ** z;
  return {
    lng: (x / size) * 360 - 180,
    lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / size))) * 180) / Math.PI,
  };
}
export interface PatrolMapProps {
  route: Coord[];
  segments?: Coord[][];
  markers?: number[];
  onPick?: (p: Coord) => void;
}
const [lng, lat] = gcj02ToWgs84(...wujing);
export default function PatrolMap(props: PatrolMapProps) {
  const [failed, setFailed] = useState(false);
  const [config,setConfig] = useState<{webKey:string;serviceHost?:string}>();
  const [error,setError] = useState('');
  const [attempt,retry] = useState(0);
  useEffect(() => {
    let live = true;
    setError('');
    request<{webKey:string;serviceHost?:string}>({url:'/patrol/map-runtime'}).then(c => {if(live)setConfig(c);})
      .catch(e => {if(live)setError(e.message || '读取地图配置失败');});
    return () => {live=false};
  },[attempt]);
  const fallback = useCallback(() => setFailed(true), []);
  // Same local ground-distance approximation as the patrol coverage calculation.
  const meters = props.route.reduce((sum, p, i, points) => {
    if (!i) return sum;
    const a = points[i-1];
    return sum + 111195 * Math.hypot(p.lat-a.lat, (p.lng-a.lng)*Math.cos(a.lat*Math.PI/180));
  }, 0);
  return <>
    <p><strong>计划线路全长 <output>{Math.round(meters).toLocaleString('zh-CN')} 米</output></strong>　{props.route.length} 个折点</p>
    {failed && <p role="status">高德地图未能加载，已切换到备用卫星地图。 <button type="button" onClick={() => setFailed(false)}>重试高德</button></p>}
    {error && <p role="alert">{error} <button type="button" onClick={()=>retry(n=>n+1)}>重试读取配置</button></p>}
    {!config && !error && <p role="status">正在读取高德地图配置…</p>}
    {config && !config.webKey && <small>尚未配置高德地图，当前显示备用卫星图。请在「安保巡检 → 巡检配置」填写凭据。</small>}
    {config?.webKey && config.serviceHost && !failed ? <PatrolAmap {...props} webKey={config.webKey} serviceHost={config.serviceHost} onFailure={fallback}/> : (config || error) && <SatelliteMap {...props}/>}
  </>;
}
function SatelliteMap({route, segments = [], markers = [], onPick}: PatrolMapProps) {
  const [center, setCenter] = useState<Coord>(
      route[0] || { lat, lng },
    ),
    [zoom, setZoom] = useState(route.length ? 17 : 15),
    [note, setNote] = useState(''), [imageryLoaded,setImageryLoaded]=useState(false), [retry,setRetry]=useState(0);
  const down = useRef<{ x: number; y: number; cx: number; cy: number } | null>(
    null,
  );
  const [cx, cy] = world(center, zoom),
    x0 = cx - 400,
    y0 = cy - 220,
    tiles = [];
  for (let x = Math.floor(x0 / tile); x <= Math.floor((x0 + 800) / tile); x++)
    for (let y = Math.floor(y0 / tile); y <= Math.floor((y0 + 440) / tile); y++)
      tiles.push(
        <image
          key={retry+'-'+zoom + '-' + x + '-' + y}
          href={
            'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/' +
            zoom +
            '/' +
            y +
            '/' +
            x
          }
          x={x * tile - x0}
          y={y * tile - y0}
          width={tile + 0.5}
          height={tile + 0.5}
          onLoad={()=>setImageryLoaded(true)}
          onError={() => setNote('影像加载失败，请检查网络或调整缩放')}
        />,
      );
  const xy = (p: Coord) => {
    const [x, y] = world(p, zoom);
    return [x - x0, y - y0];
  };
  const svg = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    let delta = 0;
    function wheel(e: WheelEvent) {
      e.preventDefault();
      delta += e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 440 : 1);
      if (Math.abs(delta) < 32) return;
      const next = Math.max(3, Math.min(20, zoom - Math.sign(delta)));
      delta = 0;
      if (next === zoom) return;
      const r = el!.getBoundingClientRect();
      const dx = ((e.clientX-r.left)/r.width - 0.5)*800;
      const dy = ((e.clientY-r.top)/r.height - 0.5)*440;
      const factor = 2 ** (next-zoom);
      setCenter(coord((cx+dx)*factor-dx,(cy+dy)*factor-dy,next));
      setZoom(next);
    }
    el.addEventListener('wheel',wheel,{passive:false});
    return () => el.removeEventListener('wheel',wheel);
  }, [cx,cy,zoom]);
  function locate() {
    navigator.geolocation?.getCurrentPosition(
      (r) => {
        setCenter({ lat: r.coords.latitude, lng: r.coords.longitude });
        setNote('');
      },
      () => setNote('无法定位，请拖动地图至项目位置'),
      { timeout: 8000 },
    );
  }
  return (
    <div>
      <div className="patrolTools">
        <button type="button" onClick={locate}>
          定位到我
        </button>
        <button type="button" onClick={() => setZoom(Math.min(20, zoom + 1))}>
          放大
        </button>
        <button type="button" onClick={() => setZoom(Math.max(3, zoom - 1))}>
          缩小
        </button>
        {route.length > 0 && (
          <button type="button" onClick={() => setCenter(route[0])}>
            回起点
          </button>
        )}
      </div>
      <svg
        ref={svg}
        viewBox="0 0 800 440"
        style={{ width: '100%', background: '#43574b', touchAction: 'none' }}
        aria-label="卫星地图，拖动浏览，点击添加线路折点"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          down.current = { x: e.clientX, y: e.clientY, cx, cy };
        }}
        onPointerMove={(e) => {
          const d = down.current;
          if (!d) return;
          const scale = 800 / e.currentTarget.clientWidth;
          setCenter(
            coord(
              d.cx - (e.clientX - d.x) * scale,
              d.cy - (e.clientY - d.y) * scale,
              zoom,
            ),
          );
        }}
        onPointerCancel={() => {
          down.current = null;
        }}
        onPointerUp={(e) => {
          const d = down.current;
          down.current = null;
          if (!d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5) return;
          const rect = e.currentTarget.getBoundingClientRect();
          onPick?.(
            coord(
              x0 + ((e.clientX - rect.left) * 800) / rect.width,
              y0 + ((e.clientY - rect.top) * 440) / rect.height,
              zoom,
            ),
          );
        }}
      >
        {tiles}
        <polyline
          fill="none"
          stroke="#ffe15c"
          strokeWidth="4"
          strokeDasharray="8 4"
          points={route.map((p) => xy(p).join(',')).join(' ')}
        />
        {segments.map((s, i) => (
          <polyline
            key={i}
            fill="none"
            stroke="#2bfac5"
            strokeWidth="3"
            points={s.map((p) => xy(p).join(',')).join(' ')}
          />
        ))}
        {route.map((p, i) => {
          const [x, y] = xy(p),
            n = markers.indexOf(i);
          return (
            <g key={i}>
              <circle
                cx={x}
                cy={y}
                r={n < 0 ? 4 : 12}
                stroke="white"
                fill="#176951"
              />
              {n >= 0 && (
                <text x={x} y={y + 5} textAnchor="middle" fill="white">
                  {n + 1}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <small>
        影像 © Esri 及其影像提供方　·　黄虚线为计划，绿线为实走　{note || (!imageryLoaded && '正在加载影像…')}{note && <button type="button" onClick={()=>{setNote('');setRetry(n=>n+1)}}>重试影像</button>}
      </small>
    </div>
  );
}
