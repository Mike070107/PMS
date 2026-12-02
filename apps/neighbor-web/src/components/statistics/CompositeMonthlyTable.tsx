import '@/styles/composite-monthly.css';
import { fmtCents, type CompositeMonthlyResponse, type CompositeMonthlyMetrics } from '@/lib/statistics';

const groups: { name: string; columns: [keyof CompositeMonthlyMetrics, string][] }[] = [
  { name: '本期', columns: [['monthDue', '当月应收'], ['adjustment', '当月调整'], ['yearDue', '当年累计应收'], ['openingArrears', '旧欠应收'], ['totalDue', '合计应收']] },
  { name: '本期实收数', columns: [['paidCurrent', '收当月'], ['paidYear', '收当年'], ['paidOld', '收旧欠'], ['prepaid', '预收'], ['collected', '实收合计']] },
  { name: '预收转入', columns: [['transferred', '预收转入']] },
  { name: '预收余额', columns: [['prepaidBalance', '预收余额']] },
  { name: '累计实收数', columns: [['yearCollected', '当年累计数'], ['oldCollected', '旧欠累计数'], ['oldRefunds', '历年退款累计']] },
  { name: '本期回收率', columns: [['monthRate', '当月'], ['yearRate', '当年'], ['oldRate', '旧欠']] },
  { name: '累计回收率', columns: [['totalRate', '累计回收率']] },
  { name: '本期欠收数', columns: [['yearArrears', '当年'], ['oldArrears', '旧欠'], ['totalArrears', '欠收合计']] },
  { name: '账面累计实收', columns: [['bookCollected', '账面累计实收']] },
  { name: '累计溢收', columns: [['overpaid', '累计溢收']] },
  { name: '收欠费', columns: [['recovered', '收欠费']] },
  { name: '当月欠收', columns: [['monthArrears', '当月欠收']] },
];
const columns = groups.flatMap(g => g.columns);

export default function CompositeMonthlyTable({ report }: { report: CompositeMonthlyResponse }) {
  if (!report.rows.length) return <div className="empty">{report.message || '当前筛选没有综合月报表 B 数据'}</div>;
  const rows = report.totals ? [...report.rows, { ...report.totals, key: 'total', label: '合计' }] : report.rows;
  return <div className="t-scroll stats-composite-scroll" tabIndex={0} aria-label="综合月报表 B，可横向滚动">
    <table className="t stats-composite-table" data-testid="composite-monthly-table">
      <thead>
        <tr><th rowSpan={2}>序号</th><th rowSpan={2}>{{ office: '小区（项目）', nature: '房屋性质', fee: '收费项目' }[report.groupBy]}</th>
          {groups.map(g => <th key={g.name} colSpan={g.columns.length} rowSpan={g.columns.length === 1 ? 2 : 1}>{g.name}</th>)}</tr>
        <tr>{groups.filter(g => g.columns.length > 1).flatMap(g => g.columns.map(([key, label]) => <th key={key}>{label}</th>))}</tr>
        <tr>{Array.from({ length: columns.length + 2 }, (_, i) => <th key={i}>[{i}]</th>)}</tr>
      </thead>
      <tbody>{rows.map((row, index) => <tr key={row.key} className={row.key === 'total' ? 'stats-total-row' : undefined}>
        <td>{index + 1}</td><td className="stats-sticky-name">{row.label}</td>
        {columns.map(([key]) => {
          const value = row[key];
          const rate = key.endsWith('Rate');
          return <td key={key} className={value < 0 ? 'num stats-num-neg' : 'num'} data-xlsx-type={rate ? 'percent' : 'currency'}>
            {rate ? value.toFixed(2) + '%' : fmtCents(value).slice(1)}
          </td>;
        })}
      </tr>)}</tbody>
    </table>
  </div>;
}
