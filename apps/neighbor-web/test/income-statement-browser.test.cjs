const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {createRequire} = require('node:module');
const {chromium} = require('playwright-core');
const esbuild = createRequire(require.resolve('vite/package.json'))('esbuild');
const app = path.resolve(__dirname,'..');
test('每日泊位购卡逐页核对、换日、跨页导出，与分项收入来源一致', async () => {
 const built=await esbuild.build({absWorkingDir:app,stdin:{contents:"import React from 'react';import {createRoot} from 'react-dom/client';import Page from './src/pages/IncomeStatement';createRoot(document.getElementById('app')).render(<Page purchases={window.daily}/>);",resolveDir:app,loader:'tsx'},bundle:true,write:false,outfile:'fixture.js',jsx:'automatic',alias:{'@':path.join(app,'src')},plugins:[{name:'fixture',setup(b){
 b.onResolve({filter:/^(@pms\/api-client|@\/lib\/auth)$/},a=>({path:a.path,namespace:'fixtures'}));
 b.onLoad({filter:/.*/,namespace:'fixtures'},a=>({contents:a.path.includes('auth')?'export const useSession=()=>({user:{id:1}})':'export const request=async input=>window.fixture(input)'}));
 }}],define:{'process.env.NODE_ENV':'"production"','import.meta.env.BASE_URL':'"/"'},logLevel:'silent'});
 const browser=await chromium.launch({executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
 try {
  for(const daily of [true,false]){
   const page=await browser.newPage({viewport:{width:960,height:800}});
   page.setDefaultTimeout(15000);
   await page.setContent('<div id="app"></div>');
   await page.evaluate(d=>{window.daily=d;window.fixture=({url,query,data})=>{
    if(url.includes('details/queries'))return {status:'completed',rows:[{database:data.database,fields:{kind:'summary',count:0,amountCents:0}}]};
    const n=query.category==='berth'&&query.source==='pms'?21:0;
    return {total:n,amountCents:n*15000,rows:!query.page?[]:Array.from({length:Math.min(20,Math.max(0,n-(query.page-1)*20))},(_,i)=>({paidAt:query.date,amountCents:15000,period:'2026-12-01 至 2026-12-31',plate:'车牌'+((query.page-1)*20+i+1),address:'2/301'}))};
   }},daily);
   await page.addStyleTag({content:built.outputFiles.find(f=>f.path.endsWith('.css')).text});
   await page.addScriptTag({content:built.outputFiles.find(f=>f.path.endsWith('.js')).text});
   await page.locator('#statement-detail thead th').first().waitFor();
   if(daily)assert.deepEqual(await page.locator('#statement-detail thead th').allTextContents(),['序号','车牌号','续费月份','金额（元）','室号']);
   if(!daily){ const table=page.getByRole('table').first(); assert.deepEqual(await table.locator('thead th').allTextContents(),['项目','MIS 笔数','MIS 金额','本系统笔数','本系统金额','差额']); const berth=table.getByRole('row').filter({hasText:'泊位费'}); await berth.getByRole('link',{name:'21 笔'}).click(); assert.match(await berth.locator('td').last().innerText(),/3,150\.00/); }
   await page.getByText('车牌1',{exact:true}).waitFor();
   await page.getByRole('button',{name:'下一页'}).click();
   await page.getByText('车牌11',{exact:true}).waitFor();
   await page.getByRole('button',{name:'下一页'}).click();await page.getByText('车牌21',{exact:true}).waitFor();
   if(daily){
    const today=await page.locator('#statement-detail h2').innerText();
    await page.locator('input').click();
    await page.locator('.ant-picker-cell-in-view:not(.ant-picker-cell-selected) .ant-picker-cell-inner').first().click();
    await page.getByText('车牌1',{exact:true}).waitFor();
    assert.notEqual(await page.locator('#statement-detail h2').innerText(),today);
    await page.setViewportSize({width:375,height:568});
    const cashierPrintCss=require('node:fs').readFileSync(path.join(app,'src/styles/apartment-cashier.css'),'utf8');
    await page.emulateMedia({media:'print'});
    await page.evaluate(css=>{
     window.print=()=>{
      const style=document.createElement('style');
      style.textContent=css;
      document.head.append(style);
      const report=document.querySelector('.berth-print-report');
      window.printed={
       rows:report.querySelectorAll('tbody tr').length,
       text:report.innerText,
       visible:getComputedStyle(report.querySelector('td')).visibility,
       shell:getComputedStyle(document.querySelector('#app')).display
      };
      style.remove();
     };
    },cashierPrintCss);
    await page.getByRole('button',{name:'打印今日清单'}).click();
    await page.waitForFunction(()=>window.printed);
    const printed=await page.evaluate(()=>window.printed);
    assert.equal(printed.shell,'none');
    assert.equal(printed.visible,'visible');
    assert.equal(printed.rows,21);
    assert.ok(printed.text.includes(today));
    assert.match(printed.text,/车牌21/);
    assert.match(printed.text,/3,150.00/);
    await page.emulateMedia({media:'screen'});
   }
   for(const size of ['50','100']){await page.getByRole('combobox').selectOption(size);assert.equal(await page.locator('#statement-detail tbody tr').count(),21);assert.equal(await page.getByRole('button',{name:'下一页'}).isDisabled(),true);}
   const event=page.waitForEvent('download');await page.getByRole('button',{name:'导出 Excel'}).click();
   const dl=await event;const {Workbook}=require('exceljs');const wb=new Workbook();await wb.xlsx.readFile(await dl.path());
   if(daily)assert.equal(wb.worksheets[0].getRow(2).getCell(3).value,'续费月份');
   assert.equal(wb.worksheets[0].rowCount,24);
   assert.equal(wb.worksheets[0].getRow(24).getCell(daily?4:7).value,3150);
   if(daily){await page.locator('input').click();await page.locator('.ant-picker-cell-in-view:not(.ant-picker-cell-selected) .ant-picker-cell-inner').first().click();await page.getByText('车牌1',{exact:true}).waitFor();}
   await page.close();
  }
 }finally{await browser.close()}
});
