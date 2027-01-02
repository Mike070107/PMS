import sqlite3
from pathlib import Path
import re
import unittest

SOURCE = (Path(__file__).parents[1] / "access-card-agent" / "ParkingDatabase.cs").read_text(encoding="utf-8-sig")
SQL = SOURCE.split('const string ReceiptSql = @"', 1)[1].split('";', 1)[0]
# Keep the application joins and comparisons. Supply a unique machine mapping
# in place of SQL Server's correlated APPLY for this offline SQLite test.
SQL = re.sub(r"OUTER APPLY .*?\) mapping", "JOIN mapping ON mapping.n=m.n", SQL, flags=re.S)
SQL = SQL.replace("dbo.", "").replace("LEFT(q.Car_ID,2)", "substr(q.Car_ID,1,2)").replace("SUBSTRING(", "substr(")


class ReceiptTest(unittest.TestCase):
    def setUp(self):
        db = self.db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript("""
        CREATE TABLE Car_Issue(P_id,P_plate,Car_ID,Car_Zt,Car_Lei,Sart_Time,End_Time,P_Effective,P_Download);
        CREATE TABLE Card_temp(Card_ID,Card_IC);
        CREATE TABLE Car_Download(Plate,Download_ID,Car_ID,Car_Zt,D_State,Car_Type,D_Stratime,D_Endtime);
        CREATE TABLE Car_Release(Pak_plate,Pak_Release,Pak_ID,Pak_CoedID,Pak_Status);
        CREATE TABLE mapping(n,park,code,cnt);
        INSERT INTO Card_temp VALUES ('card','ic');
        INSERT INTO Car_Issue VALUES (1,'TEST','card',0,1,'start','end','000000001010101010101','000000001010101010101');
        """)
        for n, code in [(5,0),(7,1),(9,0),(11,2),(13,1),(15,0),(17,1),(19,2),(21,3)]:
            db.execute("INSERT INTO mapping VALUES (?,1,?,1)", (n, code))
            db.execute("INSERT INTO Car_Download VALUES ('TEST',?,'ic',0,0,1,'start','end')", (n,))
            for _ in range(3 if n >= 15 else 1):
                db.execute("INSERT INTO Car_Release VALUES ('TEST',?,1,?,1)", (n, code))

    def test_first_phase_and_scoped_read(self):
        self.db.execute("UPDATE Car_Issue SET P_Effective='0000101', P_Download='0000101'")
        self.assertEqual(self.read(5,'0000101'), [1])
        self.assertEqual(self.read(7,'0000101'), [1])
        self.assertEqual(self.read(9,'0000101'), [])

    def read(self, machine, scope="000000001010101010101"):
        return [r[6] for r in self.db.execute(SQL, {"issue":1, "plate":"TEST", "scope":scope}) if r[0] == machine]

    def test_equivalent_release_rows(self):
        for n in (9,11,13,15,17,19,21):
            self.assertEqual(self.read(n), [1], n)

    def test_conflict(self):
        self.db.execute("INSERT INTO Car_Release VALUES ('TEST',15,1,0,0)")
        self.assertNotEqual(self.read(15), [1])

    def test_duplicate_queue(self):
        self.db.execute("INSERT INTO Car_Download SELECT * FROM Car_Download WHERE Download_ID=15")
        self.assertGreater(len(self.read(15)), 1)

    def test_wrong_time(self):
        self.db.execute("UPDATE Car_Download SET D_Endtime='old' WHERE Download_ID=15")
        self.assertEqual(self.read(15), [0])

    def test_stale_start_time(self):
        self.db.execute("UPDATE Car_Download SET D_Stratime='previous' WHERE Download_ID=15")
        self.assertEqual(self.read(15), [0])

    def test_mapping_conflict(self):
        self.db.execute("INSERT INTO Car_Release VALUES ('TEST',15,1,3,1)")
        self.assertEqual(sorted(self.read(15)), [0, 1])

    def test_missing_release(self):
        self.db.execute("DELETE FROM Car_Release WHERE Pak_Release=15")
        self.assertEqual(self.read(15), [0])


if __name__ == "__main__":
    unittest.main()
