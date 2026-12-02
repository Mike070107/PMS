-- 2026-12-02 18:25 北京时间旧 MIS 截图基准。仅用于同快照对账。
-- psql -X -v ON_ERROR_STOP=1 -f tools/audit-mis-monthly-202612.sql
-- 后续收款会改变欠收。新水位产生的差额须按逐笔变化解释。
WITH expected(office_code, month_due, year_due, old_due, month_open, year_open, old_open) AS (
  VALUES ('01',94853.30,1326889.60,223555.90,40287.80,465132.10,101394.10),
         ('02',112176.10,1523080.70,138228.30,42506.10,496451.40,94368.70),
         ('03',143110.80,1867019.60,141130.90,62445.00,735885.40,74099.50)
), bills AS (
  SELECT office_code, period, amount_cents::numeric/100 AS amount,
         paid_date IS NULL OR paid_date >= DATE '2027-01-01' AS open_at_end,
         paid_date IS NULL OR paid_date >= DATE '2026-01-01' AS open_at_start
  FROM mis_mirror_bill
  WHERE office_code IN ('01','02','03') AND trim(nature_code) IN ('01','04')
    AND period ~ '^[0-9]{6}$' AND period <= '202612' AND refund_date IS NULL
), actual AS (
  SELECT office_code,
    SUM(amount) FILTER (WHERE period='202612') AS month_due,
    SUM(amount) FILTER (WHERE period>='202601') AS year_due,
    SUM(amount) FILTER (WHERE period<'202601' AND open_at_start) AS old_due,
    SUM(amount) FILTER (WHERE period='202612' AND open_at_end) AS month_open,
    SUM(amount) FILTER (WHERE period>='202601' AND open_at_end) AS year_open,
    SUM(amount) FILTER (WHERE period<'202601' AND open_at_end) AS old_open
  FROM bills GROUP BY office_code
)
SELECT e.office_code, v.metric, v.expected, round(v.actual,2) AS actual,
       round(v.actual-v.expected,2) AS difference
FROM expected e LEFT JOIN actual a USING (office_code)
CROSS JOIN LATERAL (VALUES
  ('当月应收',e.month_due,a.month_due), ('当年累计应收',e.year_due,a.year_due),
  ('年初旧欠应收',e.old_due,a.old_due), ('合计应收',e.year_due+e.old_due,a.year_due+a.old_due),
  ('当月欠收',e.month_open,a.month_open), ('当年欠收',e.year_open,a.year_open),
  ('旧欠余额',e.old_open,a.old_open), ('欠收合计',e.year_open+e.old_open,a.year_open+a.old_open),
  ('当月率',round(100*(1-e.month_open/e.month_due),2),round(100*(1-a.month_open/nullif(a.month_due,0)),2)),
  ('当年率',round(100*(1-e.year_open/e.year_due),2),round(100*(1-a.year_open/nullif(a.year_due,0)),2)),
  ('旧欠率',round(100*(1-e.old_open/e.old_due),2),round(100*(1-a.old_open/nullif(a.old_due,0)),2)),
  ('累计率',round(100*(1-(e.year_open+e.old_open)/(e.year_due+e.old_due)),2),
            round(100*(1-(a.year_open+a.old_open)/nullif(a.year_due+a.old_due,0)),2))
) v(metric,expected,actual)
WHERE v.actual IS DISTINCT FROM v.expected ORDER BY 1,2;
