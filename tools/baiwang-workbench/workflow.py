import hashlib
import json
import sqlite3
import time
from contextlib import closing


class Refused(Exception):
    """PMS 明确拒绝本次确认，尚未受理。"""


class PrinterUnavailable(Exception):
    """目前尚未向驱动提交，可以核对设备后重试。"""


class InvoiceJobs:
    def __init__(self, path, api, print_original):
        self.path, self.api, self.print_original = path, api, print_original
        with closing(self.connect()) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS jobs (
                receipt TEXT PRIMARY KEY, hash TEXT NOT NULL, device TEXT NOT NULL, state TEXT NOT NULL,
                number TEXT, amountCents INTEGER, spoolId INTEGER, digest TEXT, detail TEXT DEFAULT ''
            )""")
            db.execute("UPDATE jobs SET state='print_unknown' WHERE state='sending'")
            if "preview" not in [r[1] for r in db.execute("PRAGMA table_info(jobs)")]:
                db.execute("ALTER TABLE jobs ADD COLUMN preview TEXT")
            db.execute("UPDATE jobs SET state='waiting' WHERE state IN ('reading','confirming')")

    def connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        return db

    def status(self, receipt):
        with closing(self.connect()) as db:
            row = db.execute("SELECT * FROM jobs WHERE receipt=?", (receipt,)).fetchone()
        if not row: return None
        result=dict(row)
        result["preview"]=json.loads(result["preview"]) if result["preview"] else None
        return result

    def pending(self):
        with closing(self.connect()) as db:
            return [r[0] for r in db.execute("SELECT receipt FROM jobs WHERE state='waiting'")]

    def confirm(self, receipt, buyer, digest, device):
        prior = self.status(receipt)
        if prior:
            if prior["hash"] != digest: raise ValueError("此收据已有另一份确认记录，请回查原订单")
            return prior
        preview = self.api.preview(receipt,buyer)
        if preview["hash"] != digest: raise ValueError("收费或抬头已变化，请重新预览")
        with closing(self.connect()) as db, db:
            inserted = db.execute("INSERT OR IGNORE INTO jobs(receipt,hash,device,state,preview) VALUES(?,?,?,'confirming',?)",
                                  (receipt,digest,device,json.dumps(preview,ensure_ascii=False))).rowcount
        if not inserted:
            row = self.status(receipt)
            if row["hash"] != digest:
                raise ValueError("此收据已有另一份确认记录，请回查原订单")
            return row
        try:
            self.api.confirm(receipt,{**buyer,"hash":digest})
        except Refused:
            with closing(self.connect()) as db, db:
                db.execute("DELETE FROM jobs WHERE receipt=? AND state='confirming'",(receipt,))
            raise
        except Exception:
            pass  # 请求可能已被受理，后续只回查。
        with closing(self.connect()) as db, db:
            db.execute("UPDATE jobs SET state='waiting' WHERE receipt=? AND state='confirming'",(receipt,))
        return self.status(receipt)

    def finish(self, receipt):
        with closing(self.connect()) as db, db:
            if not db.execute("UPDATE jobs SET state='reading',detail='' WHERE receipt=? AND state IN ('waiting','retry')",(receipt,)).rowcount:
                return
        state, detail, spool = "retry", "回查尚未完成，可继续回查原订单", None
        try:
            row = self.status(receipt)
            for delay in [0,1,2,3,5,8]:
                time.sleep(delay)
                try:
                    result = self.api.reconcile(receipt)
                    if result["state"] != "issued":
                        continue
                    number = result["number"]
                    if row["hash"] != result.get("hash"):
                        raise ValueError("回查结果与确认的票面不一致，已停止送印")
                    if row["number"] and row["number"] != number:
                        raise ValueError("原订单返回了不同的票号")
                    with closing(self.connect()) as db, db:
                        db.execute("UPDATE jobs SET number=?,amountCents=? WHERE receipt=?",(number,result["amountCents"],receipt))
                    row["number"] = number
                    original = self.api.original(receipt,number)
                    break
                except (TimeoutError,ConnectionError):
                    continue
            else:
                return
            with closing(self.connect()) as db, db:
                db.execute("UPDATE jobs SET number=?,amountCents=?,digest=?,state='sending' WHERE receipt=?",
                           (number,result["amountCents"],hashlib.sha256(original).hexdigest(),receipt))
            state, detail = "print_unknown", "驱动送印结果待核对，请检查打印队列"
            spool = self.print_original(original,row["device"],number)
            state, detail = "spooled", ""
        except PrinterUnavailable as exc:
            state, detail = "retry", str(exc)
        except Exception as exc:
            if state == "retry" and isinstance(exc,(Refused,ValueError)):
                detail = str(exc)
        finally:
            with closing(self.connect()) as db, db:
                db.execute("UPDATE jobs SET state=?,detail=?,spoolId=? WHERE receipt=?",(state,detail,spool,receipt))
