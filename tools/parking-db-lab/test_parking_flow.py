import sqlite3
import unittest
from pathlib import Path

SRC = (Path(__file__).parents[1] / 'access-card-agent' / 'ParkingDatabase.cs').read_text(encoding='utf-8-sig')

class ParkingFlow(unittest.TestCase):
    def test_registration_order(self):
        add = SRC.split('if (task.kind == "add_vehicle")',1)[1].split('if (task.kind == "renew_vehicle")',1)[0]
        self.assertLess(add.index('PrepareRegistration('), add.index('"AddIssue"'))
        self.assertLess(add.index('VerifyVehicle('), add.index('transaction.Commit()'))

    def test_renewal_prunes_before_vendor_updates_all_rows(self):
        renew = SRC.split('if (task.kind == "renew_vehicle")',1)[1].split('if (task.kind == "delete_vehicle")',1)[0]
        self.assertLess(renew.index('RetireStaleChannels('), renew.index('"Palte_extend"'))
        self.assertIn('PrepareCurrentChannels(', renew)

    def test_only_inactive_old_downloads_are_removed(self):
        sql = SRC.split('const string RetireSql = @"', 1)[1].split('";', 1)[0]
        guard = sql.split('IF EXISTS (', 1)[1].split(')\nBEGIN', 1)[0]
        guard = guard.replace(' WITH(UPDLOCK,HOLDLOCK)', '').replace('ISNULL(', 'IFNULL(').replace('LEN(', 'LENGTH(')
        delete = 'DELETE FROM ' + sql.split('DELETE FROM ', 1)[1]
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.execute('CREATE TABLE Car_Download(Plate, Download_ID, Car_Zt)')
        params = dict(plate='A', bits='001' + '0'*253)
        db.executemany('INSERT INTO Car_Download VALUES (?,?,?)',
                       [('A', 3, 1), ('A', 4, 1), ('A', 5, 0), ('B', 4, 1)])
        for channel, state in [(4, 2), (3, None), (257, 0), (0, 1), (None, 0)]:
            db.execute("INSERT INTO Car_Download VALUES ('A',?,?)", (channel, state))
            self.assertIsNotNone(db.execute(guard, params).fetchone())
            db.execute('DELETE FROM Car_Download WHERE rowid=5')
        self.assertIsNone(db.execute(guard, params).fetchone())
        db.execute(delete, params)
        self.assertEqual(db.execute('SELECT * FROM Car_Download ORDER BY Plate').fetchall(),
                         [('A', 3, 1), ('B', 4, 1)])

    def test_family_renewal_preserves_inactive_withdrawals(self):
        renew = SRC.split('if (task.kind == "renew_vehicle")',1)[1].split('if (task.kind == "delete_vehicle")',1)[0]
        self.assertIn('FamilyRenewalSql', renew)
        sql = SRC.split('const string FamilyRenewalSql = @"',1)[1].split('";',1)[0]
        self.assertLess(sql.index('WITH(UPDLOCK,HOLDLOCK)'), sql.index('EXEC dbo.Palte_extend'))
        self.assertIn('NOT EXISTS', sql)
        self.assertIn('Pak_Release', sql)
        self.assertIn('SUBSTRING(@bits', sql)
        self.assertIn('Car_Zt=2', sql.split('EXEC dbo.Palte_extend')[1])

    def test_paid_renewal_with_retired_channels(self):
        self.assertIn("protectWithdrawals", SRC)
        self.assertIn("D_State=w.attempts", SRC)
        self.assertIn("q.Download_ID IN (23,25)", SRC)
        self.assertIn("sent.Where(confirmed.Contains)", SRC)

    def test_delete_waits_after_commit(self):
        delete = SRC.split('if (task.kind == "delete_vehicle")',1)[1].split('if (task.kind == "download_vehicle")',1)[0]
        self.assertLess(delete.index('transaction.Commit()'), delete.index('WaitForWithdrawal('))
        self.assertIn('Car_Download WHERE Plate=@plate', SRC.split('private static void WaitForWithdrawal(',1)[1].split('private static',1)[0])

    def test_confirmation_requires_all_channels(self):
        wait = SRC.split('private static Dictionary<string, object> WaitForDownloadConfirmation(',1)[1]
        self.assertIn('AllDownloadsConfirmed(', wait)
        self.assertIn('Car_Zt', wait)
        self.assertNotIn('SET Car_Zt=0', wait)

if __name__ == '__main__':
    unittest.main()
