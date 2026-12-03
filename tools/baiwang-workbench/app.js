"use strict";
const $=id=>document.getElementById(id);
const fields=[["name","购买方名称",100],["taxId","纳税人识别号",20],["address","地址",100],["telephone","电话",30],["bank","开户行",100],["account","账号",50],["phone","推送手机",11],["email","推送邮箱",85]];
for(const [id,label,max] of fields){
  const row=document.createElement("div"), input=document.createElement("input"), title=document.createElement("label"), error=document.createElement("span");
  title.htmlFor=id;title.textContent=label;input.id=id;input.maxLength=max;input.autocomplete="off";
  error.id=id+"Error";error.className="error";input.setAttribute("aria-describedby",error.id);row.className="field";
  row.append(title,input,error);$(["phone","email"].includes(id)?"deliveryFields":"buyerFields").append(row);
}
let setup,receipt="",draft=null,job=null,busy=false,kind="person",timer,version=0;
let saved={person:{},company:{}};
const label={confirming:"PMS 正在确认开票",waiting:"后台已提交，正在回查原订单",reading:"正在回查原票并核对票号、金额",sending:"正在向默认打印机提交",retry:"等待继续回查或送印",print_unknown:"打印结果待核对",spooled:"已提交打印队列"};
async function api(action,body={},binary=false){
  const r=await fetch("/api/"+action,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(50000)});
  if(!r.ok){const data=await r.json().catch(()=>({}));throw Error(data.message||"本机后台暂未响应")}
  return binary?r.blob():r.json();
}
function buyer(){
  return Object.fromEntries([["kind",kind],...fields.map(([id])=>[id,id==="taxId"&&kind==="person"?"":$(id).value.trim()]),["note",$("note").value.trim()]]);
}
function controls(){
  $("formfields").disabled=Boolean(job)||busy;
  $("taxId").disabled=kind==="person";$("taxId").required=kind==="company";$("name").required=true;
  $("check").disabled=Boolean(job)||busy||!setup;
  $("confirm").disabled=Boolean(job)||!draft||busy||!setup||setup.printer.offline;
  $("new").disabled=busy;$("retry").disabled=busy;
}
function message(text){$("status").textContent=text}
function setError(id,msg){
  const i=$(id);if(msg)i.setAttribute("aria-invalid","true");else i.removeAttribute("aria-invalid");
  $(id+"Error").textContent=msg||"";
}
function invalidate(){
  draft=null;$("preview").hidden=true;controls();saveTab();
  message("编辑完成后，请预览开票资料。");
}
function saveTab(){
  if(receipt)sessionStorage.setItem("baiwangForm",JSON.stringify({receipt,kind,saved:{...saved,[kind]:buyer()},draft}));
}
$("formfields").addEventListener("input",e=>{
  if(e.target.name==="kind")return;
  if($(e.target.id+"Error"))setError(e.target.id,"");
  invalidate();
});
for(const radio of document.querySelectorAll("[name=kind]"))radio.onchange=()=>{
  saved[kind]=buyer();kind=radio.value;
  for(const [id] of fields){$(id).value=saved[kind][id]||"";setError(id,"")}
  $("note").value=saved[kind].note||"";invalidate();
};
function valid(){
  const b=buyer(), problems=[];
  if(!b.name || (kind==="person"&&(b.name.length<2||b.name.length>96)))problems.push(["name",kind==="person"?"请输入 2 至 96 个字符的自然人名称":"请填写公司全称"]);
  if(kind==="company"&&!/^(?:[A-Z0-9]{15}|[A-Z0-9]{17,18}|[A-Z0-9]{20})$/i.test(b.taxId))problems.push(["taxId","请填写有效的公司纳税人识别号"]);
  if(b.phone&&!/^1\d{10}$/.test(b.phone))problems.push(["phone","请填写 11 位手机号"]);
  if(b.email&&(b.email.split(";").length>4||b.email.split(";").some(x=>!/^[^\s@;]+@[^\s@;]+\.[^\s@;]+$/.test(x))))problems.push(["email","请核对邮箱，多个地址用英文分号分开"]);
  for(const [id,msg] of problems)setError(id,msg);
  if(problems.length)$(problems[0][0]).focus();
  return !problems.length;
}
function renderPreview(data){
  const i=data.invoice;$("seller").textContent=i.xsfMc;$("sellerTax").textContent=i.xsfNsrsbh;
  const items=$("items");items.replaceChildren();
  function lineItem(x){
    const line=document.createElement("div");line.className="item";
    for(const [label,val] of [["项目名称",x.spmcJc],["数量",x.sl],["含税单价",x.dj],["税率",Number(x.slv)*100+"%"],["含税金额",x.je]]){
      const cell=document.createElement("div"),head=document.createElement("span");head.textContent=label;cell.append(head,document.createTextNode(String(val)));line.append(cell);
    }
    items.append(line);
  }
  let page=1,size=10;
  function list(){
    items.replaceChildren();
    const count=i.detailParam.length;
    i.detailParam.slice((page-1)*size,page*size).forEach(lineItem);
    if(count<=10)return;
    const pager=document.createElement("div"),select=document.createElement("select"),info=document.createElement("span");
    pager.className="pager";select.setAttribute("aria-label","每页明细条数");
    for(const n of [10,50,100])select.add(new Option("每页 "+n+" 条",String(n),false,n===size));
    select.onchange=()=>{size=Number(select.value);page=1;list()};
    info.textContent="第 "+page+" / "+Math.ceil(count/size)+" 页";pager.append(select,info);
    for(const [s,step,disabled] of [["上一页",-1,page===1],["下一页",1,page*size>=count]]){
      const btn=document.createElement("button");btn.type="button";btn.textContent=s;btn.disabled=disabled;
      btn.onclick=()=>{page+=step;list()};pager.append(btn);
    }
    items.append(pager);
  }
  list();
  $("net").textContent=i.hjje;$("tax").textContent=i.hjse;$("gross").textContent="¥"+i.jshj;
  const summary=[[i.gmfzrrbs==="Y"?"自然人":"公司",i.gmfMc,i.gmfNsrsbh]];
  for(const [title,val] of [["地址",i.gmfDz],["电话",i.gmfDh],["开户行",i.gmfYh],["账号",i.gmfZh],["备注",i.bz]]){
    if(val)summary.push([title,val]);
  }
  summary.push(["推送",[i.gmfMobile,i.gmfEmail].filter(Boolean).join(" · ")||"未填写"]);
  $("review").textContent=summary.map(x=>x.filter(Boolean).join(" · ")).join("\n");
  $("preview").hidden=false;
}
$("editor").onsubmit=async e=>{
  e.preventDefault();if(busy||job||!valid())return;
  busy=true;draft=null;controls();message("正在读取 PMS 收费明细…");
  try{draft=await api("preview",{receipt,buyer:buyer()});renderPreview(draft);saveTab();message("请核对抬头、收费明细及推送信息，再确认开票并打印。")}
  catch(e){message(e.message);$("preview").hidden=true}finally{busy=false;controls()}
};
function display(row){
  job=row;controls();if(!row)return;
  if(row.preview?.invoice && !draft){
    draft=row.preview;const inv=draft.invoice;kind=inv.gmfzrrbs==="Y"?"person":"company";
    document.querySelector('[name=kind][value="'+kind+'"]').checked=true;
    const keys={name:"gmfMc",taxId:"gmfNsrsbh",address:"gmfDz",telephone:"gmfDh",bank:"gmfYh",account:"gmfZh",email:"gmfEmail",phone:"gmfMobile",note:"bz"};
    for(const [id,key] of Object.entries(keys))$(id).value=inv[key]||"";
    renderPreview(draft);controls();
  }
  message(row.state==="spooled"&&setup.sandbox?"默认打印机驱动联调通过":label[row.state]||row.state);
  $("details").textContent=[row.number&&"票号 "+row.number,row.amountCents!=null&&"价税合计 ¥"+(row.amountCents/100).toFixed(2),
    row.spoolId&&"Windows 作业号 "+row.spoolId,row.device,row.detail].filter(Boolean).join(" · ");
  $("pdf").hidden=!row.number;$("retry").hidden=row.state!=="retry";
  clearTimeout(timer);
  if(["confirming","waiting","reading","sending"].includes(row.state))timer=setTimeout(refresh,700);
}
async function refresh(){
  const v=version;
  try{const {job:row}=await api("status",{receipt});if(v===version&&row)display(row)}
  catch(e){if(v===version){message(e.message);timer=setTimeout(refresh,2500)}}
}
$("confirm").onclick=async()=>{
  if(!draft||busy||job)return;
  busy=true;controls();message("正在提交已核对的预览…");
  try{const {job:row}=await api("confirm",{receipt,buyer:buyer(),hash:draft.hash,device:setup.printer.name});display(row)}
  catch(e){message(e.message);await refresh()}finally{busy=false;controls()}
};
$("retry").onclick=async()=>{
  busy=true;controls();try{await api("continue",{receipt});await refresh();timer=setTimeout(refresh,900)}catch(e){message(e.message)}finally{busy=false;controls()}
};
$("pdf").onclick=async()=>{
  const win=window.open("about:blank","_blank");if(!win)return;win.opener=null;
  try{const blob=await api("original",{receipt},true);const url=URL.createObjectURL(blob);win.location=url;setTimeout(()=>URL.revokeObjectURL(url),120000)}
  catch(e){win.close();message(e.message)}
};
async function start(fresh){
  clearTimeout(timer);version++;busy=true;job=draft=null;controls();
  try{
    const linked=/^#(DEMO-[0-9A-F]{16})$/.exec(location.hash)?.[1];
    setup=await api("setup",{receipt:fresh?"":linked||localStorage.getItem("sandboxReceipt")||""});receipt=setup.receipt;
    if(setup.sandbox)history.replaceState(null,"","#"+receipt);
    if(setup.sandbox)localStorage.setItem("sandboxReceipt",receipt);
    $("receipt").textContent=receipt;$("device").textContent=setup.printer.name+(setup.printer.offline?"（脱机）":"");
    $("new").hidden=!setup.sandbox;$("loginPanel").hidden=setup.sandbox;
    $("mode").textContent=setup.sandbox?"本机联调 · 模拟百旺回执 · 默认打印机驱动输出至临时文件":"本机 PMS · 确认后将正式开具并送至本机默认打印机";
    $("editor").reset();kind="person";saved={person:{},company:{}};for(const [id] of fields)setError(id,"");
    $("preview").hidden=$("pdf").hidden=$("retry").hidden=true;$("details").textContent="";
    $("seller").textContent="预览后读取";$("sellerTax").textContent="—";
    message("编辑购买方资料后，预览本张收据。");
    let tab;try{tab=JSON.parse(sessionStorage.getItem("baiwangForm"))}catch{}
    if(tab?.receipt===receipt&&["person","company"].includes(tab.kind)){
      kind=tab.kind;saved=tab.saved;document.querySelector('[name=kind][value="'+kind+'"]').checked=true;
      for(const [id] of fields)$(id).value=saved[kind][id]||"";
      $("note").value=saved[kind].note||"";
    }
    await refresh();
    if(job&&tab?.receipt===receipt&&tab.draft?.hash===job.hash)renderPreview(tab.draft);
  }catch(e){message(e.message)}finally{busy=false;controls()}
}
$("new").onclick=()=>start(true);
for(const action of ["sms","login"])$(action).onclick=async()=>{
  $(action).disabled=true;try{await api(action,{code:$("code").value});$("loginState").textContent=action==="sms"?"验证码已请求":"PMS 后台已连接百旺";if(action==="login")$("code").value=""}
  catch(e){$("loginState").textContent=e.message}finally{$(action).disabled=false}
};
start(false);
