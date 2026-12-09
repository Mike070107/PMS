import { useEffect, useRef, useState } from 'react';
import { gcj02ToWgs84, wgs84ToGcj02 } from '@pms/shared-types';
import type { Coord, PatrolMapProps } from './PatrolMap';

type Position = [number, number];
interface MapView {
  on(event: 'click', cb: (e: { lnglat: {getLng(): number; getLat(): number} }) => void): void;
  add(items: object[]): void;
  remove(items: object[]): void;
  setCenter(pos: Position): void;
  zoomIn(): void;
  zoomOut(): void;
  destroy(): void;
}
interface SDK {
  Map: new (el: HTMLElement, options: object) => MapView;
  TileLayer: { Satellite: new () => object; RoadNet: new () => object };
  Polyline: new (options: object) => object;
  CircleMarker: new (options: object) => object;
  Text: new (options: object) => object;
}
declare global {
  interface Window { AMap?: SDK; _AMapSecurityConfig?: { serviceHost: string } }
}
let loadedIdentity = '';
let loading: Promise<SDK> | undefined;
function loadMap(webKey: string, serviceHost: string) {
  const identity = webKey + ':' + serviceHost;
  if (loadedIdentity && loadedIdentity !== identity) {
    // The SDK binds credentials globally. Start a new document before switching tenants or keys.
    location.reload();
    return Promise.reject(Error('正在切换高德地图配置'));
  }
  loadedIdentity = identity;
  if (window.AMap) return Promise.resolve(window.AMap);
  if (!loading) loading = new Promise<SDK>((resolve, reject) => {
    const script = document.createElement('script');
    const fail = () => { clearTimeout(timer); script.remove(); loading = undefined; reject(Error('高德地图加载失败')); };
    const timer = window.setTimeout(fail, 12000);
    window._AMapSecurityConfig = {serviceHost: location.origin + serviceHost};
    script.src = 'https://webapi.amap.com/maps?v=2.0&key=' + encodeURIComponent(webKey);
    script.onload = () => { clearTimeout(timer); if (window.AMap) resolve(window.AMap); else fail(); };
    script.onerror = fail;
    document.head.appendChild(script);
  });
  return loading;
}
export const wujing: Position = [121.455367, 31.038718];
const position = (p: Coord) => wgs84ToGcj02(p.lng, p.lat);
const empty: never[] = [];
export default function PatrolAmap({route, segments = empty, markers = empty, onPick, onFailure, webKey, serviceHost}: PatrolMapProps & {webKey:string; serviceHost:string; onFailure: () => void}) {
  const host = useRef<HTMLDivElement>(null);
  const pick = useRef(onPick);
  pick.current = onPick;
  const [initial] = useState(() => route[0] ? position(route[0]) : wujing);
  const [view, setView] = useState<{sdk: SDK; map: MapView}>();
  const [note, setNote] = useState('');
  useEffect(() => {
    let active = true;
    let map: MapView | undefined;
    loadMap(webKey,serviceHost).then(sdk => {
      if (!active || !host.current) return;
      map = new sdk.Map(host.current, {center: initial, zoom: initial === wujing ? 15 : 17, scrollWheel: true, doubleClickZoom: false,
        layers: [new sdk.TileLayer.Satellite(), new sdk.TileLayer.RoadNet()]});
      map.on('click', e => {
        const [lng, lat] = gcj02ToWgs84(e.lnglat.getLng(), e.lnglat.getLat());
        pick.current?.({lng,lat});
      });
      setView({sdk,map});
    }).catch(() => { if (active) onFailure(); });
    return () => { active = false; map?.destroy(); };
  }, [initial,onFailure,webKey,serviceHost]);
  useEffect(() => {
    if (!view) return;
    const {sdk,map} = view;
    const shapes: object[] = [];
    const line = (points: Coord[], color: string, dashed: boolean) => {
      if (points.length >= 2) shapes.push(new sdk.Polyline({path: points.map(position), strokeColor: color, strokeWeight: 4, strokeStyle: dashed ? 'dashed' : 'solid', bubble:true}));
    };
    line(route,'#ffe15c',true);
    segments.forEach(s => line(s,'#2bfac5',false));
    route.forEach((p,i) => {
      const index = markers.indexOf(i);
      if (index >= 0) shapes.push(new sdk.Text({position:position(p),text:String(index+1),anchor:'center',bubble:true}));
      else shapes.push(new sdk.CircleMarker({center:position(p),radius:4,fillColor:'#176951',fillOpacity:1,strokeColor:'#fff',strokeWeight:1,bubble:true}));
    });
    if (shapes.length) map.add(shapes);
    return () => { if (shapes.length && host.current?.isConnected) map.remove(shapes); };
  }, [view,route,segments,markers]);
  return <>
    <div className="patrolTools">
      <button type="button" disabled={!view} onClick={() => navigator.geolocation?.getCurrentPosition(r => view?.map.setCenter(wgs84ToGcj02(r.coords.longitude,r.coords.latitude)), () => setNote('无法定位，请拖动地图至项目位置'), {timeout:8000})}>定位到我</button>
      <button type="button" disabled={!view} onClick={() => view?.map.zoomIn()}>放大</button>
      <button type="button" disabled={!view} onClick={() => view?.map.zoomOut()}>缩小</button>
      {!!route.length && <button type="button" onClick={() => view?.map.setCenter(position(route[0]))}>回起点</button>}
    </div>
    <div ref={host} aria-label="高德卫星地图" style={{width:'100%',height:'clamp(240px, 48vw, 520px)'}} />
    <small>{view ? '黄虚线为计划，绿线为实走' : '正在加载高德地图…'}　{note}</small>
  </>;
}
