"""PMS 收银台使用的 Windows 本机原票打印接收器。"""
import argparse
import json
import os
import re
import sqlite3
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import pymupdf
from printer import default_device, send_original
from workflow import PrinterUnavailable


def verify_original(number, raw):
    if not re.fullmatch(r"[0-9]{20}", number) or not raw.startswith(b"%PDF-"):
        raise ValueError("票号或原票格式错误")
    with pymupdf.open(stream=raw, filetype="pdf") as doc:
        if doc.needs_pass or not 1 <= len(doc) <= 50:
            raise ValueError("原票无法读取")
        if not any(re.search(r"(?<!\d)" + number + r"(?!\d)", p.get_text()) for p in doc):
            raise ValueError("本机读取的原票与回查票号不一致")


class PrintLedger:
    def __init__(self, path):
        self.path = path
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS spool(number TEXT PRIMARY KEY, device TEXT, job INTEGER)")
            # 未取得作业号的占位即结果未知，进程重启也保留。

    def submit(self, number, raw, device_info, send, driver_test, *, reprint_id=None):
        key = number if reprint_id is None else f"reprint:{number}:{reprint_id}"
        with closing(sqlite3.connect(self.path, timeout=10)) as db:
            with db:
                db.execute("BEGIN IMMEDIATE")
                old = db.execute("SELECT device,job FROM spool WHERE number=?", (key,)).fetchone()
                if old:
                    device, job = old
                    if job is None:
                        raise RuntimeError("已尝试送印，请核对 Windows 打印队列")
                    return dict(state="spooled", device=device, job=job, driverTest=driver_test)
                device = device_info()["name"]
                db.execute("INSERT INTO spool(number,device) VALUES(?,?)", (key, device))
            try:
                job = send(raw, device, number, driver_test=driver_test)
            except PrinterUnavailable:
                with db:
                    db.execute("DELETE FROM spool WHERE number=?", (key,))
                raise
            with db:
                db.execute("UPDATE spool SET job=? WHERE number=?", (job, key))
            return dict(state="spooled", device=device, job=job, driverTest=driver_test)


class CashierPrinter(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def trusted(self):
        return (self.path in ("/invoice", "/reprint") and self.headers.get("Host") == "127.0.0.1:18759"
                and self.headers.get("Origin") in self.server.origins)

    def reply(self, status, payload=None):
        data = json.dumps(payload, ensure_ascii=False).encode() if payload is not None else b""
        self.send_response(status)
        if self.trusted():
            self.send_header("Access-Control-Allow-Origin", self.headers["Origin"])
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "POST")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Invoice-Number, X-Reprint-Id")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if data:
            self.wfile.write(data)

    def do_OPTIONS(self):
        self.reply(204 if self.trusted() else 403)

    def do_POST(self):
        if not self.trusted():
            return self.reply(403)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if self.headers.get_content_type() != "application/pdf" or not 0 < length <= 12 * 1024 * 1024:
                return self.reply(400, {"message": "原票格式或大小不符合要求"})
            self.connection.settimeout(20)
            number = self.headers.get("X-Invoice-Number", "")
            reprint_id = None
            if self.path == "/reprint":
                reprint_id = self.headers.get("X-Reprint-Id", "")
                if not re.fullmatch(r"[0-9a-f]{32}", reprint_id):
                    return self.reply(400, {"message": "补打作业标识无效"})
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ValueError("原票传输不完整")
            try:
                verify_original(number, raw)
            except (ValueError, RuntimeError) as exc:
                return self.reply(400, {"message": str(exc)})
            driver_test = self.headers["Origin"] in self.server.test_origins
            result = self.server.ledgers[driver_test].submit(number, raw, default_device, send_original, driver_test, reprint_id=reprint_id)
        except PrinterUnavailable as exc:
            return self.reply(503, {"message": str(exc)})
        except RuntimeError:
            return self.reply(409, {"message": "送印结果待核对，请查看 Windows 打印队列"})
        except Exception:
            return self.reply(503, {"message": "打印服务暂不可用，请核对本机设备及原作业"})
        self.reply(200, result)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--origin", action="append", required=True)
    parser.add_argument("--driver-test", action="store_true", help="驱动输出到临时文件")
    parser.add_argument("--driver-test-origin", action="append", default=[], help="仅对指定联调来源使用驱动文件")
    args = parser.parse_args()
    test_origins = set(args.origin if args.driver_test else args.driver_test_origin)
    if not test_origins.issubset(args.origin):
        parser.error("驱动测试来源必须同时列在允许来源中")
    for origin in args.origin:
        if origin == "http://127.0.0.1:18758" and origin not in test_origins:
            parser.error("隔离收银台只允许驱动测试模式")
        u = urlsplit(origin)
        if (u.scheme != "https" and not (u.scheme == "http" and u.hostname in ("localhost", "127.0.0.1"))) or not u.hostname or u.username or u.password or u.path or u.query or u.fragment:
            parser.error("请指定收银台完整来源（协议、主机和端口）")
    folder = Path(os.environ["LOCALAPPDATA"]) / "PMS" / "CashierPrinter"
    folder.mkdir(parents=True, exist_ok=True)
    with ThreadingHTTPServer(("127.0.0.1", 18759), CashierPrinter) as server:
        server.origins = set(args.origin)
        server.test_origins = test_origins
        server.ledgers = {mode: PrintLedger(folder / ("test.sqlite" if mode else "printer.sqlite"))
                          for mode in {origin in test_origins for origin in args.origin}}
        server.serve_forever()


if __name__ == "__main__":
    main()
