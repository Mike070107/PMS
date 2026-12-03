const assert = require("node:assert/strict");
const {chromium} = require("playwright-core");
const {existsSync} = require("node:fs");

(async()=>{
  const executablePath=["C:/Program Files/Google/Chrome/Application/chrome.exe","C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
  const browser=await chromium.launch({executablePath,headless:true});
  try{
    const url="http://127.0.0.1:18756";
    for(const [kind,width,height] of [["person",1366,768],["company",390,640]]){
      const context=await browser.newContext({viewport:{width,height}});
      try{
        const errors=[];const page=await context.newPage();page.on("pageerror",e=>errors.push(e.message));
        await page.goto(url);await page.waitForFunction(()=>document.querySelector("#mode").textContent.includes("模拟百旺"));
        await page.locator('[value="'+kind+'"]').check();
        await page.locator("#check").click();
        assert.equal(await page.locator("#name").getAttribute("aria-invalid"),"true");
        if(kind==="company")assert.equal(await page.locator("#taxId").getAttribute("aria-invalid"),"true");
        const name=kind==="company"?"测试设备维护有限公司":"测试维修住户";
        await page.locator("#name").fill(name);
        if(kind==="company"){
          assert.equal(await page.locator("#taxId").getAttribute("aria-invalid"),"true");
          await page.locator("#taxId").fill("91310000000000000X");
          await page.locator("#address").fill("联调园区一号");
          await page.locator("#email").fill("billing@example.invalid");
        }
        await page.locator("#check").click();
        await page.locator("#preview").waitFor({timeout:40000});
        assert.match(await page.locator("#review").innerText(),new RegExp(name));
        await page.locator("#note").fill("测试编辑");
        assert.equal(await page.locator("#confirm").isEnabled(),false);
        await page.locator("#check").click();
        await page.waitForFunction(()=>!document.querySelector("#confirm").disabled);
        assert.equal(await page.locator("#gross").innerText(),"¥37.60");
        assert.match(await page.locator("#review").innerText(),/测试编辑/);
        if(kind==="company")assert.match(await page.locator("#review").innerText(),/联调园区一号/);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await Promise.all([page.waitForResponse(r=>r.url().endsWith("/api/confirm")&&r.status()===200),page.locator("#confirm").click()]);
        await page.waitForFunction(()=>document.querySelector("#status").textContent.match(/回查|确认开票|提交|驱动联调通过/));
        await page.reload();
        await page.waitForFunction(()=>document.querySelector("#status").textContent==="默认打印机驱动联调通过",{},{timeout:150000});
        const proof=await page.locator("#details").innerText();
        assert.match(proof,/票号 99\d{18}/);assert.match(proof,/Windows 作业号 \d+/);
        const receipt=await page.locator("#receipt").innerText();
        const raw=await page.evaluate(async receipt=>{
          const r=await fetch("/api/original",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({receipt})});
          const bytes=new Uint8Array(await r.arrayBuffer());
          const ledger=await (await fetch("/api/status",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({receipt})})).json();
          const sha=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
          return {status:r.status,mime:r.headers.get("content-type"),signature:String.fromCharCode(...bytes.slice(0,5)),matched:sha===ledger.job.digest};
        },receipt);
        assert.deepEqual(raw,{status:200,mime:"application/pdf",signature:"%PDF-",matched:true});
        await page.reload();await page.waitForFunction(()=>document.querySelector("#details").textContent.includes("Windows 作业号"));
        assert.equal(await page.locator("#details").innerText(),proof);assert.equal(await page.locator("#confirm").isEnabled(),false);
        assert.deepEqual(errors,[]);console.log(kind,width+"x"+height,receipt,proof);
      }finally{await context.close()}
    }
  }finally{await browser.close()}
})().catch(e=>{console.error(e.message);process.exitCode=1});
