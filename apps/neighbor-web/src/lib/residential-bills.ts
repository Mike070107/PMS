export interface MisBill { id:string; feeCode:string; feeName:string; period:string; amountCents:number; updatedAt?:string }
export interface MisHouse { houseKey:string; address:string; ownerName:string; communityId:number; communityName?:string; amountCents:number; billCount:number; periodFrom:string; periodTo:string; phone?:string;phoneMasked:string; contactEligible:boolean }
export interface Notice extends Omit<MisHouse,'billCount'|'periodFrom'|'periodTo'> { bills:MisBill[] }
export interface CollectionPreview { excludedHolds?:{houseKey:string;reason:string;until:string}[]; notices:Notice[]; totalCents:number; billCount:number; fingerprint:string; queriedAt:string; sourceLabel:string; skipped:string[]; contactEligibleCount:number; contactWarning:string; smsAvailable:false; smsReason:string }
export interface FeeSummary {receivableCents:number;paidCents:number;unpaidCents:number;unpaidHouses:number;adjustmentCount?:number;adjustmentCents?:number;netPaidCents?:number}
export interface FeeGroup extends FeeSummary {feeCode:string;feeName:string;category:string}
export type Category='all'|'property'|'berth'|'other';
export function chinaDate(now=new Date()){return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(now)}
export function trendRange(mode:'week'|'month',now=new Date()){
 const to=chinaDate(now),d=new Date(to+'T00:00:00Z');
 if(mode==='week')d.setUTCDate(d.getUTCDate()-((d.getUTCDay()+6)%7));else d.setUTCDate(1);
 return {from:d.toISOString().slice(0,10),to};
}
export function collectionRate(receivable:number,paid:number){return receivable>0?Math.round(paid/receivable*1000)/10:null}
export function sumCents(values:number[]){return values.reduce((a,b)=>{if(!Number.isSafeInteger(b)||!Number.isSafeInteger(a+b))throw new Error('金额超出安全范围');return a+b},0)}
export function cents(value:number){if(!Number.isSafeInteger(value))throw new Error('金额超出安全范围');return (value/100).toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2})}
export function periodLabel(value:string){return /^\d{6}$/.test(value)?value.slice(0,4)+'年'+Number(value.slice(4))+'月':value||'未记录'}
export function escapeHtml(value:unknown){return String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!))}
export function feeCategory(name:string):Category{return /泊位|车位|停车/.test(name)?'berth':/物业/.test(name)||(/管理费/.test(name)&&!/停车/.test(name))?'property':'other'}
export function noticeSmsText(n:Notice){
 const valid=/^(?!0000)\d{4}(0[1-9]|1[0-2])$/;
 const periods=[...new Set(n.bills.map(b=>b.period).filter(p=>valid.test(p)))].sort();
 const ranges:string[]=[];
 for(let i=0;i<periods.length;){
  let end=i+1;
  while(end<periods.length&&periods[end].slice(0,4)===periods[i].slice(0,4)&&Number(periods[end].slice(4))===Number(periods[end-1].slice(4))+1)end++;
  const first=periods[i],last=periods[end-1];
  ranges.push(`${first.slice(0,4)}年${Number(first.slice(4))}${end-i>1?'-'+Number(last.slice(4)):''}月`);i=end;
 }
 const unknown=n.bills.some(b=>!valid.test(b.period));
 const scope=ranges.length?ranges.join('、')+(unknown?'及部分账期待核对的账单':''):'账期待核对的账单';
 return `${n.address}业主您好，您有${scope}共计${cents(n.amountCents)}元的物业费账单待缴纳，请及时联系物业管理处核对办理，感谢您对我们工作的支持!`;
}
// Only equal monthly charges can be combined: MIS does not expose a unit price.
export function noticeRows(bills:MisBill[]){
 const groups=new Map<string,MisBill[]>(),rows:MisBill[]=[];
 for(const b of bills){
  if(!/^(?!0000)\d{4}(0[1-9]|1[0-2])$/.test(b.period)){rows.push({...b});continue}
  const key=JSON.stringify([b.feeCode,b.feeName,b.amountCents]);
  const group=groups.get(key);if(group)group.push(b);else groups.set(key,[b]);
 }
 for(const group of groups.values()){
  const sorted=[...group].sort((a,b)=>a.period.localeCompare(b.period));
  const counts=new Map<string,number>();for(const b of sorted)counts.set(b.period,(counts.get(b.period)||0)+1);
  const ordinal=(b:MisBill)=>Number(b.period.slice(0,4))*12+Number(b.period.slice(4))-1;
  for(let i=0;i<sorted.length;){
   let end=i+1;
   while(end<sorted.length&&counts.get(sorted[end-1].period)===1&&counts.get(sorted[end].period)===1&&ordinal(sorted[end])===ordinal(sorted[end-1])+1)end++;
   const first=sorted[i],last=sorted[end-1];
   const period=end-i===1?periodLabel(first.period):first.period.slice(0,4)===last.period.slice(0,4)?`${first.period.slice(0,4)}年${Number(first.period.slice(4))}—${Number(last.period.slice(4))}月`:`${periodLabel(first.period)}—${periodLabel(last.period)}`;
   rows.push({...first,period,amountCents:sumCents(sorted.slice(i,end).map(b=>b.amountCents))});i=end;
  }
 }
 return rows;
}
export interface NoticeTemplate{orgSuffix:string;signatureSuffix:string;phone:string;serviceHours:string;address:string;bankHolder:string;bankName:string;bankAccount:string;payMethods:string;onlineTitle:string;onlineText:string;notes:string[];liability:string;showBatchNo:boolean;showPhone:boolean;qrImageUrl:string}
export const DEFAULT_NOTICE_TEMPLATE:NoticeTemplate={orgSuffix:'物业服务中心',signatureSuffix:'物业管理处',phone:'',serviceHours:'8:30–17:30 · 周一至周日',address:'',bankHolder:'',bankName:'',bankAccount:'',payMethods:'现金 / 微信 / 支付宝 / 刷卡',onlineTitle:'线上缴费已开通',onlineText:'微信扫码进入缴费页，选房号、勾账期即可付款，实时销账，电子收据当场生成。',notes:['扫码后请先核对房号与账期，系统按所选账期逐期销账。','转账或前台缴费，款项到账后 1 个工作日内自动销账。','需发票或纸质收据请到服务中心登记抬头与税号。'],liability:'本单为欠费提醒，不作为收款凭证；缴费以收据或电子收据为准。',showBatchNo:true,showPhone:true,qrImageUrl:''};
export function renderNoticeDocument(notices:Notice[],options:{queriedAt:string;batchNo:string;paper:'A5'|'A4';printedAt?:Date;template?:Partial<NoticeTemplate>}){
 const esc=escapeHtml,pages:string[]=[],printedDate=chinaDate(options.printedAt??new Date()),t:NoticeTemplate={...DEFAULT_NOTICE_TEMPLATE,...(options.template||{})};
 const periodCell=(value:string)=>{const s=String(value??'');if(s.length!==6)return s;const y=Number(s.slice(0,4)),m=Number(s.slice(4));return y>=1900&&y<=2999&&m>=1&&m<=12?periodLabel(s):s};
 const cn=(value:number)=>{const D=['零','壹','贰','叁','肆','伍','陆','柒','捌','玖'],U=['','拾','佰','仟'],S=['','万','亿'];const n=Math.abs(Math.round(value||0));if(!n)return '零元整';const seg=(x:number)=>{const parts:number[]=[];let r=x;while(r>0){parts.push(r%10000);r=Math.floor(r/10000)}let out='';for(let i=parts.length-1;i>=0;i--){const sec=parts[i];if(!sec)continue;let part='',zero=false;const ds=String(sec).split('').map(Number);for(let k=0;k<ds.length;k++){const v=ds[k];if(!v){zero=true;continue}if(zero&&part)part+='零';zero=false;part+=D[v]+U[ds.length-k-1]}if(out&&sec<1000)out+='零';out+=part+S[i]}return out.replace(/零+/g,'零').replace(/零$/,'')};const yuan=Math.floor(n/100),jiao=Math.floor((n%100)/10),fen=n%10;let text=yuan?seg(yuan)+'元':'';if(jiao)text+=D[jiao]+'角';if(fen){if(yuan&&!jiao)text+='零';text+=D[fen]+'分'}if(!fen)text+='整';return text};
 for(const n of notices){
  if(!Number.isSafeInteger(n.amountCents)||n.bills.some(b=>!Number.isSafeInteger(b.amountCents))||!Number.isSafeInteger(n.bills.reduce((s,b)=>s+b.amountCents,0)))throw new Error('金额超出安全范围');
  const displayRows=[...n.bills].sort((a,b)=>String(a.period).localeCompare(String(b.period)));
  const count=Math.max(1,Math.ceil(displayRows.length/12));
  for(let page=0;page<count;page++){
   const rows=displayRows.slice(page*12,(page+1)*12),last=page===count-1;
   const community=n.communityName||'',office=/^枫桦(?:景苑)?(?:一期|二期)?$/.test(community)?'枫桦景苑':community;
   const footer = last ? `
    <div class="total"><span>待缴合计<small>Total amount due</small></span><b>¥${cents(n.amountCents)}</b></div>
    <div class="upper">人民币大写　${cn(n.amountCents)}</div>
    <section class="payment"><h2>缴费方式 <small>Payment options</small></h2>
     <div class="method"><b>服务中心<small>Service centre</small></b><div>${[t.address,t.phone,t.serviceHours,t.payMethods].filter(Boolean).map(esc).join('　')}</div></div>
     <div class="method"><b>银行转账<small>Bank transfer</small></b><div>
      ${t.bankHolder?`<div>户名 / Payee　${esc(t.bankHolder)}</div>`:''}
      ${t.bankName?`<div>开户行 / Bank　${esc(t.bankName)}</div>`:''}
      ${t.bankAccount?`<div>账号 / Account　<strong class="account">${esc(t.bankAccount)}</strong></div>`:'收款账号请向服务中心核实。 / Contact the service centre for account details.'}
     </div></div>
     <aside>转账请注明楼号、室号及账期。<small>Include your building, unit and billing period in the transfer reference.</small></aside>
     <div class="online">${t.qrImageUrl?`<img class="qr" src="${esc(t.qrImageUrl)}" alt="缴费二维码"><div><b>扫码缴费 / Scan to pay</b><small>请先核对房号与账期。</small></div>`:`<div><b>${esc(t.onlineTitle)}</b> ${esc(t.onlineText)}</div>`}</div>
     <div class="notes">${t.notes.map(note=>`<div>${esc(note)}</div>`).join('')}</div>
    </section><footer><div>${esc(t.liability)}</div><div class="signature">${esc(office)}${esc(t.signatureSuffix)}</div></footer>`
    : '<p class="continue">续页 / 明细见下页 / Continued on the next page</p>';
   pages.push(`<article class="notice" data-notice-page="${page+1}" data-density="${rows.length>4?'compact':'normal'}">
    <header><b>${esc(t.bankHolder||office+t.orgSuffix)}</b><span>${esc(community)}</span></header>
    <div class="title"><div><h1>物业费催缴通知单</h1><small>Property Fee Payment Reminder</small></div>
     <div class="meta">开单日期 / Issue date<b>${esc(printedDate)}</b>${t.showBatchNo?'编号 '+esc(options.batchNo):''}</div></div>
    <section class="facts"><div>业主 / Owner<b>${esc(n.ownerName||'住户')}</b></div><div>物业地址 / Property address<b>${esc(n.address)}</b></div>
     ${t.showPhone&&n.phoneMasked?`<div>电话 / Phone<b>${esc(n.phoneMasked)}</b></div>`:''}</section>
    <p class="lead">尊敬的业主，以下物业服务费尚待缴纳。请核对房号、账期及金额后缴费。<small>Dear homeowner, please check the property, billing period and amount below before making your payment.</small></p>
    <table><thead><tr><th>收费项目 / Item</th><th>账期 / Billing period</th><th>金额 / Amount (CNY)</th></tr></thead>
    <tbody>${rows.map(b=>`<tr><td>${esc(b.feeName)}</td><td>${esc(periodCell(b.period))}</td><td>${cents(b.amountCents)}</td></tr>`).join('')}</tbody></table>
    ${footer}<div class="pages">第 ${page+1} / ${count} 页</div></article>`);
  }
 }
 const sheets:string[]=[];
 const perSheet=options.paper==='A4'?2:1;
 for(let i=0;i<pages.length;i+=perSheet)sheets.push(`<section class="paper">${pages.slice(i,i+perSheet).join('')}</section>`);
 return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>缴费通知单</title><style>
 @page {size:${perSheet===2?'A4 landscape':'A5 portrait'};margin:0}
 *{box-sizing:border-box}body{margin:0;background:white;color:black;font:9pt/1.38 "Microsoft YaHei",sans-serif}
 .paper{width:${perSheet===2?'297':'148'}mm;height:210mm;padding:9mm;break-after:page;display:grid;${perSheet===2?'grid-template-columns:repeat(2,minmax(0,1fr));gap:18mm;':'grid-template-columns:minmax(0,1fr);'}}
 .paper:last-child{break-after:auto}.notice{min-width:0;overflow-wrap:anywhere;display:flex;flex-direction:column;align-self:start}
 header,.title,.total,footer{display:flex;justify-content:space-between;align-items:baseline;gap:3mm}
 header{border-bottom:1.25pt solid;padding-bottom:2mm}header b{border-left:3pt solid;padding-left:2mm}
 .title{margin:4mm 0 2mm}.title h1{font:20pt/1.2 SimSun,serif;margin:0}small{display:block;font:8pt/1.3 Arial,"Microsoft YaHei",sans-serif}
 .title small{font-size:10pt}.meta{text-align:right;font-size:7pt}.meta b,.facts b{display:block;font-size:9pt}
 .facts{display:flex;gap:6mm;border-top:.5pt solid;padding-top:2mm;font-size:8pt}
 .lead{margin:3mm 0}.lead small{margin-top:1mm}table{border-collapse:collapse;width:100%;table-layout:fixed}
 th,td{text-align:left;padding:1.6mm 1mm}th{font-size:8pt;border-top:.8pt solid;border-bottom:.5pt solid}td{border-bottom:.4pt solid #999}
 th:last-child,td:last-child{text-align:right;width:30%;font-variant-numeric:tabular-nums}
 .total{border-top:1pt solid;padding-top:2mm;font-weight:700;font-size:12pt}.total b{font:700 21pt Arial}.upper{text-align:right;font-size:8pt;margin:1mm 0 3mm}
 .payment{border-top:.6pt solid}.payment h2{font-size:12pt;margin:2mm 0}.payment h2 small{display:inline;font-size:9pt}
 .method{display:grid;grid-template-columns:30mm 1fr;gap:2mm;padding:1.6mm 0;border-bottom:.45pt solid;font-size:8pt}
 .account{font:700 11pt Arial;word-break:break-all}.payment aside{margin:2mm 0;border-left:1.8pt solid;padding-left:2mm;font-weight:700}
 .online{display:flex;align-items:center;gap:2mm;font-size:8pt}.qr{width:18mm;height:18mm;object-fit:contain;filter:grayscale(1)}
 .notes,footer,.pages{font-size:7pt}.notes{margin-top:1mm}footer{border-top:.5pt solid;margin-top:2mm;padding-top:1mm}.signature{text-align:right}
 .pages{text-align:right}.continue{border-top:1pt solid;padding-top:2mm}
 [data-density=compact]{font-size:8pt;line-height:1.25}[data-density=compact] .payment{display:flow-root}[data-density=compact] .online:has(.qr){float:right;flex-direction:row-reverse;margin:1mm 0 0 2mm}[data-density=compact] .payment aside{margin:1mm 0}[data-density=compact] .method{padding:.8mm 0}[data-density=compact] .upper,[data-density=compact] .payment h2{margin:1mm 0}[data-density=compact] .title small{font-size:8pt}[data-density=compact] .lead small{margin-top:0}[data-density=compact] .total{padding:0}[data-density=compact] td{padding:.45mm 1mm}
 [data-density=compact] .title{margin:1.8mm 0}[data-density=compact] h1{font-size:16pt}[data-density=compact] .lead{margin:1.4mm 0}
 @media screen{body{background:#eee;padding:12px}.paper{background:white;margin:0 auto 12px}}
 </style></head><body>${sheets.join('')}</body></html>`;
}
/** Both the preview window and print iframe use the same A5 printable area. */
export function fitNoticePages(doc: Document) {
 for (const notice of doc.querySelectorAll<HTMLElement>('article.notice')) {
  const sheet = notice.parentElement!;
  const available = sheet.getBoundingClientRect().height - 18 * 96 / 25.4;
  for (const scale of [1, .96, .92, .88, .84, .80]) {
   notice.style.setProperty('zoom', String(scale));
   if (notice.getBoundingClientRect().height <= available + .5) break;
  }
  if (notice.getBoundingClientRect().height > available + .5) {
   throw new Error('通知单内容超出纸面，请缩短模板说明后重试');
  }
 }
}
export async function printNotices(notices:Notice[],options:{queriedAt:string;batchNo:string;paper:'A5'|'A4';template?:Partial<NoticeTemplate>},isCurrent:()=>boolean=()=>true,beforePrint?:(pageCount:number)=>Promise<unknown>){
 if(!isCurrent())return;
 const frame=document.createElement('iframe');frame.title='缴费通知单打印';frame.style.cssText='position:fixed;left:-20000px;top:0;width:800px;height:1000px;border:0';document.body.appendChild(frame);
 const doc=frame.contentDocument;if(!doc){frame.remove();throw new Error('打印文档未能打开，请重试')}
 doc.open();doc.write(renderNoticeDocument(notices,options));doc.close();await doc.fonts.ready;await new Promise(r=>setTimeout(r,250));
 if(!isCurrent()){frame.remove();return}
 try{fitNoticePages(doc);if(beforePrint)await beforePrint(doc.querySelectorAll('section.paper').length)}catch(e){frame.remove();throw e}
 if(!isCurrent()){frame.remove();return}
 const close=()=>{frame.remove();window.removeEventListener('afterprint',close)};frame.contentWindow!.addEventListener('afterprint',close,{once:true});setTimeout(()=>{if(frame.isConnected)frame.remove()},300000);frame.contentWindow!.focus();frame.contentWindow!.print();
}
