// Isolated real-browser fixture: no API or authentication; all data is explicit test data.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import HousePicker from '../src/components/HousePicker';
import AddressSearch from '../src/components/AddressSearch';
import UniSearch from '../src/components/cashier/UniSearch';
import '../src/styles/app.css';
import '../src/styles/guards.css';
const communities: any[] = [{id:1,name:'测试一期',mainLane:'198',buildings:[{id:11,lane:'198',buildingNo:'2',houses:[{id:111,roomNo:'201',ownerName:'甲'}]}]},{id:2,name:'测试二期',mainLane:'228',buildings:[{id:22,lane:'228',buildingNo:'6',houses:[{id:222,roomNo:'502',ownerName:'乙'}]}]}];
for (const c of communities) c.buildings.push({id:50+c.id,lane:c.mainLane,buildingNo:'5',houses:[{id:500+c.id,roomNo:'902'},{id:510+c.id,roomNo:'903'}]});
communities.push({
 id:3, name:'吴泾一村', mainLane:null,
 buildings:[{id:33, lane:null, roadName:'吴泾一村', buildingNo:'18',
 houses:Array.from({length:50}, (_,i)=>({id:300+i,roomNo:String(101+i),ownerName:'测试长名称'.repeat(12)}))}],
});
const shopCommunity = [{...communities[1], buildings:[
 {id:22,lane:'228',buildingNo:'6',houses:[{id:222,roomNo:'502',ownerPhone:'13900002345'}]},
 {id:23,lane:null,roadName:'永德路',buildingNo:'234',houses:[{id:2340,roomNo:'商铺',propertyType:'商铺'}]},
]}];
function Fixture(){
 const [query,setQuery]=useState(''),[house,setHouse]=useState<any>(null),[pub,setPub]=useState<any>(null);
 return <div style={{padding:20,maxWidth:900}}>
 <section id="house"><HousePicker communities={communities} value={house} publicValue={pub} allowPublicArea onPick={p=>{setHouse(p);setPub(null)}} onPublicPick={p=>{setPub(p);setHouse(null)}} onIncomplete={()=>{setHouse(null);setPub(null)}}/></section>
 <section id="list"><AddressSearch communities={communities} value={query} onChange={setQuery}/><output>{query}</output></section>
 <section id="uni"><UniSearch communities={communities} onPick={p=>{(window as any).picked=p}} search={async term=>{
  (window as any).terms=[...((window as any).terms||[]),term];
  if(term==='NO_MATCH') await new Promise<void>(ok=>{(window as any).finishEmpty=ok});
  const houses=communities.flatMap(c=>c.buildings.flatMap((b:any)=>b.houses.map((h:any)=>({id:h.id,communityId:c.id,communityName:c.name,lane:b.lane,buildingNo:b.buildingNo,roomNo:h.roomNo,owner:null}))));
  if (term === '5/902') return {houses:houses.filter(h=>h.roomNo==='902'),addressMatches:[501,502],vehicles:[],accessCards:[]};
  return {houses:term.includes('228')?houses.filter(h=>h.communityId===2):term.includes('198')?houses.filter(h=>h.communityId===1):[],vehicles:term==='沪TEST'? [{id:5,houseId:111,plateNo:'沪TEST'}]:[],accessCards:[]};
 }}/></section>
 <button id="outside">其他输入焦点</button>
 <section id="shop"><HousePicker communities={shopCommunity} onPick={p=>{(window as any).selectedShop=p.houseId}}/></section>
 </div>;
}
createRoot(document.getElementById('root')!).render(<Fixture/>);
