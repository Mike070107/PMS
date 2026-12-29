(async()=>{
 if(location.origin!=='https://hmpay.sandpay.com.cn'||location.pathname!=='/merchant/index'||document.querySelector('input[type=password]:not([hidden])')?.offsetWidth)return {state:'login'};
 const fmt=t=>new Date(t+28800000).toISOString().slice(0,19).replace('T',' ');
 const now=Date.now();
 try{
  const query=async (beginDate,endDate)=>{const body=new URLSearchParams({sEcho:'1',iColumns:'17',sColumns:','.repeat(16),iDisplayStart:'0',iDisplayLength:'10',beginDate,endDate,beginTime:'',endTime:'',merchantOrderNo:'',bankTrxNo:'',trxType:'',status:'',refundFundFrom:'',payWayName:'ALIPAY,WEIXIN',bankOrderNo:'',storeNo:'',storeName:'',termNo:'',timeDimension:'PAY_SUCCESS'});'merchantOrderNo bankOrderNo function payTypeNameDesc payWayNameDesc trxTypeDesc function function function function createTimeDesc paySuccessTimeDesc function function function function '.split(' ').forEach((v,i)=>body.set('mDataProp_'+i,v));const r=await fetch('/merchant/merchant/trade/ajaxPaymentList',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'XMLHttpRequest'},body:JSON.stringify([...body].map(([name,value])=>({name,value}))),redirect:'error',signal:AbortSignal.timeout(8000)});if(!r.ok)throw Error('http'+r.status);return r.json()};
  const data=await query(fmt(now-300000),fmt(now+1000));
  if(!Array.isArray(data.aaData))return {state:'login'};
  if(Number(data.iTotalDisplayRecords)!==data.aaData.length||data.aaData.length>10)return {state:'overflow'};
  const keys='merchantNo branchStoreNo termNo trxNo orderAmount paySuccessTime successRefundAmount refundStatusViewDesc trxType status payWayCode'.split(' ');
  const rows=data.aaData.filter(r=>r.merchantNo===MARKER).map(r=>Object.fromEntries(keys.map(k=>[k,r[k]])));
  if(data.aaData.length&&!rows.length)return {state:'error'};
  return {state:'ok',rows};
 }catch(e){return {state:e instanceof SyntaxError?'login':'error'}}
})()