import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock
from workflow import InvoiceJobs


class InvoiceWorkflowTest(unittest.TestCase):
    def test_confirm_lost_then_query_print_once_across_restarts(self):
        with tempfile.TemporaryDirectory() as folder:
            api = Mock()
            api.preview.return_value = {"hash":"a"*64,"invoice":{}}
            api.confirm.side_effect = TimeoutError()
            api.reconcile.return_value = dict(state="issued", number="10000000000000000001", amountCents=3000, hash="a"*64)
            api.original.side_effect = [TimeoutError(),b"verified"]
            device = Mock(return_value=42)
            path = Path(folder) / "jobs.sqlite"
            jobs = InvoiceJobs(path, api, device)
            args = ("receipt-A", {"kind":"person","name":"测试住户"}, "a"*64, "printer")
            state = jobs.confirm(*args)
            jobs.finish(state["receipt"])
            restarted = InvoiceJobs(path, api, device)
            self.assertEqual(restarted.confirm(*args)["state"], "spooled")
            restarted.finish("receipt-A")
            self.assertEqual(device.call_count, 1)
            self.assertEqual(api.confirm.call_count, 1)
            self.assertEqual(api.original.call_count, 2)
            self.assertEqual(restarted.status("receipt-A")["spoolId"], 42)

    def test_uncertain_print_does_not_send_again(self):
        with tempfile.TemporaryDirectory() as folder:
            api, device = Mock(), Mock(side_effect=OSError("after StartDoc"))
            api.preview.return_value = {"hash":"b"*64,"invoice":{}}
            api.original.return_value = b"verified"
            api.reconcile.return_value = dict(state="issued", number="10000000000000000002", amountCents=1000, hash="b"*64)
            jobs = InvoiceJobs(Path(folder)/"jobs.sqlite",api,device)
            jobs.confirm("B",{}, "b"*64,"printer")
            jobs.finish("B")
            self.assertEqual(jobs.status("B")["state"], "print_unknown")
            jobs.finish("B")
            self.assertEqual(device.call_count, 1)

    def test_different_confirmed_preview_never_prints(self):
        with tempfile.TemporaryDirectory() as folder:
            api, device = Mock(), Mock()
            api.preview.return_value = {"hash":"c"*64,"invoice":{}}
            api.reconcile.return_value = dict(state="issued",number="10000000000000000003",amountCents=3760,hash="d"*64)
            api.original.return_value = b"other"
            jobs = InvoiceJobs(Path(folder)/"jobs.sqlite",api,device)
            jobs.confirm("C",{}, "c"*64,"printer")
            jobs.finish("C")
            device.assert_not_called()
            api.original.assert_not_called()
