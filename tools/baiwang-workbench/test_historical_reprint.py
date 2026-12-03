import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from cashier_printer import PrintLedger


class HistoricalReprintTest(unittest.TestCase):
    def test_cashier_and_two_explicit_copies_have_distinct_jobs(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Path(tmp) / "spool.sqlite"
            send = Mock(side_effect=[10, 11, 12])
            args = ("99000000000000000001", b"%PDF-", lambda: {"name": "printer"}, send, False)
            ledger = PrintLedger(store)
            self.assertEqual(ledger.submit(*args)["job"], 10)
            self.assertEqual(ledger.submit(*args, reprint_id="a"*32)["job"], 11)
            self.assertEqual(PrintLedger(store).submit(*args, reprint_id="a"*32)["job"], 11)
            self.assertEqual(ledger.submit(*args, reprint_id="b"*32)["job"], 12)
            self.assertEqual(ledger.submit(*args)["job"], 10)
            self.assertEqual(send.call_count, 3)
