import argparse
import base64
import hashlib
import json
import os
import re
import subprocess
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, urlsplit

import requests

from printer import default_device, send_original
from workflow import InvoiceJobs, Refused

ROOT = Path(__file__).resolve().parent


class Pms:
    def __init__(self, base, token):
        url = urlsplit(base)
        if url.scheme != "http" or url.hostname != "127.0.0.1" or url.username or url.password or url.query or url.fragment:
            raise ValueError("测试台仅连接本机 PMS API")
        self.base = base.rstrip("/") + "/fees/baiwang/"
        self.auth = {"Authorization":"Bearer "+token}

    def request(self, method, path, body=None):
        try:
            r = requests.request(method,self.base+path,json=body,headers=self.auth,allow_redirects=False,timeout=(3,30))
        except requests.exceptions.Timeout as exc:
            raise TimeoutError("等待 PMS 回执超时") from exc
        except requests.exceptions.ConnectionError as exc:
            raise ConnectionError("暂时无法连接本机 PMS") from exc
        if not 200 <= r.status_code < 300:
            try: message = r.json().get("message")
            except ValueError: message = ""
            if not isinstance(message,str): message = "请核对提交的字段"
            if r.status_code in (502,503,504): raise ConnectionError(message or "PMS 暂未取得百旺回执")
            error = Refused if r.status_code in (400,401,403,404,409,422) else ValueError
            raise error(message or "PMS 请求暂未完成")
        return r

    def route(self,receipt,action):
        return "receipts/"+quote(receipt,safe="")+"/"+action

    def preview(self,r,b): return self.request("POST",self.route(r,"preview"),b).json()
    def confirm(self,r,b): return self.request("POST",self.route(r,"confirm"),b).json()
    def reconcile(self,r): return self.request("POST",self.route(r,"reconcile"),{}).json()

    def original(self,r,number):
        resp = self.request("GET",self.route(r,"original.pdf"))
        if (not re.fullmatch(r"\d{20}",number) or resp.headers.get("Content-Disposition") != 'inline; filename="'+number+'.pdf"'
                or resp.headers.get("Content-Type","").split(";")[0] != "application/pdf"
                or len(resp.content)>12*1024*1024 or not resp.content.startswith(b"%PDF-")):
            raise ValueError("原票内容或票号与 PMS 回执不符")
        return resp.content


def sandbox_api(data):
    api_dir = ROOT.parents[1]/"apps"/"api"
    child = subprocess.Popen(["node","-r","ts-node/register/transpile-only","test/baiwang-workbench-sandbox.ts"],
                             cwd=api_dir,env={**os.environ,"BAIWANG_SANDBOX_DATA":str(data)},stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE,encoding="utf8",creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        ready = json.loads(child.stdout.readline())
        return Pms(ready["api"],ready["token"]),child
    except Exception:
        child.terminate()
        raise RuntimeError("本机 PMS 隔离服务启动失败") from None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port",type=int,default=18756)
    parser.add_argument("--local-pms",action="store_true")
    args = parser.parse_args()
    sandbox = not args.local_pms
    origin = f"http://127.0.0.1:{args.port}"
    # 绑定端口后再启动子进程和恢复任务，防止同一测试页的多个进程争抢任务。
    http = ThreadingHTTPServer(("127.0.0.1",args.port),BaseHTTPRequestHandler)
    root = Path(os.environ.get("LOCALAPPDATA",tempfile.gettempdir()))/"PMS"/"BaiwangWorkbench"
    allowed_receipt = ""
    child = None
    if sandbox:
        data = root/"sandbox"
        data.mkdir(parents=True,exist_ok=True)
    else:
        base,token = os.environ["PMS_TEST_API"],os.environ["PMS_TEST_TOKEN"]
        allowed_receipt = os.environ["PMS_TEST_RECEIPT"].strip()
        if not allowed_receipt: raise ValueError("请指定本次联调的 PMS 收据号")
        api = Pms(base,token)
        payload = token.split(".")[1]
        auth = json.loads(base64.urlsafe_b64decode(payload+"="*(-len(payload)%4)))
        identity = json.dumps([base,auth["sub"],auth.get("tenantId")])
        data = root/hashlib.sha256(identity.encode()).hexdigest()[:24]
        data.mkdir(parents=True,exist_ok=True)
    # 每个本机业务身份只允许一个工作进程持有账本。
    import msvcrt
    lease = open(data/"workbench.lock","a+b")
    lease.seek(0)
    msvcrt.locking(lease.fileno(),msvcrt.LK_NBLCK,1)
    if sandbox: api,child = sandbox_api(data)
    jobs = InvoiceJobs(data/"print-jobs.sqlite",api,lambda b,d,n:send_original(b,d,n,driver_test=sandbox))
    pool = ThreadPoolExecutor(max_workers=3)
    scheduled = set()
    guard = threading.Lock()
    def schedule(r):
        with guard:
            if r in scheduled: return
            scheduled.add(r)
        def run():
            try: jobs.finish(r)
            finally:
                with guard: scheduled.discard(r)
        pool.submit(run)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*args): pass
        def reply(self,code,body,kind="application/json"):
            if not isinstance(body,bytes): body=json.dumps(body,ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type",kind)
            self.send_header("Cache-Control","no-store")
            self.send_header("Content-Length",str(len(body)))
            self.send_header("X-Content-Type-Options","nosniff")
            self.send_header("Content-Security-Policy","default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
            self.end_headers()
            self.wfile.write(body)
        def do_GET(self):
            files = {"/":("index.html","text/html; charset=utf-8"),"/app.js":("app.js","text/javascript; charset=utf-8"),"/style.css":("style.css","text/css; charset=utf-8")}
            if self.headers.get("Host")!=origin[7:] or self.path not in files:
                return self.reply(404,{})
            name,mime=files[self.path]
            self.reply(200,(ROOT/name).read_bytes(),mime)
        def do_POST(self):
            if self.headers.get("Origin")!=origin or self.headers.get("Host")!=origin[7:]:
                return self.reply(403,{})
            try:
                size=int(self.headers.get("Content-Length",0))
                if not 0<size<8192 or self.headers.get_content_type()!="application/json":
                    return self.reply(400,{})
                req=json.loads(self.rfile.read(size))
                if not isinstance(req,dict): return self.reply(400,{})
                if self.path=="/api/setup":
                    receipt=api.request("POST","sandbox/receipt",{"receipt":req.get("receipt","")}).json()["receipt"] if sandbox else allowed_receipt
                    try: device=default_device()
                    except OSError: device={"name":"未取得默认打印机","offline":True}
                    return self.reply(200,dict(sandbox=sandbox,printer=device,receipt=receipt))
                if self.path in ("/api/sms","/api/login") and not sandbox:
                    path="connection/sms" if self.path.endswith("/sms") else "connection/login"
                    return self.reply(200,api.request("POST",path,{"code":req.get("code","")} if path.endswith("/login") else {}).json())
                r=req.get("receipt","")
                if not isinstance(r,str) or not (re.fullmatch(r"DEMO-[A-F0-9]{16}",r) if sandbox else r==allowed_receipt):
                    return self.reply(400,{"message":"收据不属于本次联调"})
                if self.path=="/api/status":
                    return self.reply(200,{"job":jobs.status(r)})
                if self.path=="/api/preview":
                    return self.reply(200,api.preview(r,req["buyer"]))
                if self.path=="/api/confirm":
                    device=default_device()
                    if device["offline"] or device["name"]!=req.get("device"):
                        raise ValueError("默认打印机已变化或脱机，请刷新后核对")
                    digest=req.get("hash","")
                    if not re.fullmatch(r"[0-9a-f]{64}",digest): raise ValueError("请重新预览")
                    state=jobs.confirm(r,req["buyer"],digest,device["name"])
                    if state["state"]=="waiting": schedule(r)
                    return self.reply(200,{"job":state})
                row=jobs.status(r)
                if not row: return self.reply(404,{"message":"此收据尚未确认"})
                if self.path=="/api/continue":
                    if row["state"] in ("retry","waiting"): schedule(r)
                    return self.reply(200,{"job":jobs.status(r)})
                if self.path=="/api/original" and row["number"]:
                    return self.reply(200,api.original(r,row["number"]),"application/pdf")
                return self.reply(404,{})
            except (ValueError,Refused,KeyError) as exc: return self.reply(422,{"message":str(exc)[:160]})
            except (ConnectionAbortedError,ConnectionResetError,BrokenPipeError): return
            except Exception: return self.reply(502,{"message":"PMS 或本机设备暂未返回结果，请按原收据回查"})
    http.RequestHandlerClass=Handler
    for r in jobs.pending(): schedule(r)
    try: http.serve_forever()
    finally:
        http.server_close()
        pool.shutdown()
        lease.close()
        if child: child.stdin.close()


if __name__=="__main__":
    main()
