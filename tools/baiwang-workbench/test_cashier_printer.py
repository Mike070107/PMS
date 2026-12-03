import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from pathlib import Path
from unittest.mock import Mock

import pymupdf
from cashier_printer import PrintLedger, verify_original
from workflow import PrinterUnavailable


class CashierPrintTest(unittest.TestCase):
    def test_spool_once_and_recover(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "print.db"
            ledger = PrintLedger(path)
            send = Mock(side_effect=[PrinterUnavailable("offline"), 42])
            args = ("99000000000000000001", b"%PDF-", lambda: {"name": "EPSON"}, send, True)
            with self.assertRaises(PrinterUnavailable):
                ledger.submit(*args)
            self.assertEqual(ledger.submit(*args)["job"], 42)
            self.assertEqual(PrintLedger(path).submit(*args)["job"], 42)
            self.assertEqual(send.call_count, 2)

    def test_two_simultaneous_requests_share_one_spool(self):
        with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(2) as pool:
            entered, finish = Event(), Event()
            ledger = PrintLedger(Path(folder) / "print.db")

            def send(*args, **kwargs):
                entered.set()
                finish.wait(3)
                return 13

            args = ("99000000000000000001", b"%PDF-", lambda: {"name": "EPSON"}, send, True)
            first = pool.submit(ledger.submit, *args)
            self.assertTrue(entered.wait(3))
            with self.assertRaises(RuntimeError):
                ledger.submit(*args)
            finish.set()
            self.assertEqual(first.result()["job"], 13)
            self.assertEqual(ledger.submit(*args)["job"], 13)

    def test_uncertain_spool_is_never_repeated(self):
        with tempfile.TemporaryDirectory() as folder:
            ledger = PrintLedger(Path(folder) / "print.db")
            send = Mock(side_effect=RuntimeError("after StartDoc"))
            args = ("99000000000000000001", b"%PDF-", lambda: {"name": "EPSON"}, send, True)
            for _ in range(2):
                with self.assertRaises(RuntimeError):
                    ledger.submit(*args)
            self.assertEqual(send.call_count, 1)

    def test_pdf_number_must_match(self):
        with pymupdf.open() as doc:
            doc.new_page().insert_text((20, 30), "99000000000000000001")
            raw = doc.tobytes()
        verify_original("99000000000000000001", raw)
        with self.assertRaises(ValueError):
            verify_original("99000000000000000002", raw)
