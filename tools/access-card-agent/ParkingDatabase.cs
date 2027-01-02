using System;
using System.Collections;
using System.Collections.Generic;
using System.Data;
using System.Data.SqlClient;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Runtime.InteropServices;

namespace Pms.AccessCardAgent
{
    internal sealed class ParkingDatabaseProbeResult
    {
        public string Database { get; set; }
        public long VehicleCount { get; set; }
        public long DownloadCount { get; set; }
        public Dictionary<string, bool> Procedures { get; set; }
    }

    internal sealed class ParkingSearchRow
    {
        public string database { get; set; }
        public Dictionary<string, object> fields { get; set; }
    }

    internal sealed class ParkingOwnerConflictException : InvalidOperationException
    {
        public ParkingOwnerConflictException(string message) : base(message) { }
    }

    /** 停车双库查询、车辆存储过程和住户资料写入能力。 */
    internal static class ParkingDatabase
    {
        internal const string ParkingExitFeeTable = "[dbo].[Car_Out]";
        internal const string ParkingExitFeeDate = "[out_Time]";
        internal const string ParkingExitFeeAmount = "[P_Shoufei]";
        private static readonly string[] RequiredProcedures =
        {
            "AddIssue", "Palte_extend", "Up_PakIssue", "Add_Del_Plate",
            "Add_DownloadCard", "Add_Release", "Get_Download"
        };

        public static ParkingDatabaseProbeResult Probe(AgentConfig config, string password, string database)
        {
            Validate(config, password, database);
            var result = new ParkingDatabaseProbeResult
            {
                Database = database,
                Procedures = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase)
            };
            using (var connection = new SqlConnection(ConnectionString(config, password, database)))
            {
                connection.Open();
                result.VehicleCount = CountIfPresent(connection, "Car_Issue");
                result.DownloadCount = CountIfPresent(connection, "Car_Download");
                foreach (var procedure in RequiredProcedures)
                    result.Procedures[procedure] = ObjectExists(connection, procedure, "P");
            }
            return result;
        }

        public static ParkingDatabaseProbeResult[] ProbeBoth(AgentConfig config, string password)
        {
            return new[]
            {
                Probe(config, password, config.ParkingPhase1Database),
                Probe(config, password, config.ParkingPhase2Database)
            };
        }

        public static bool CanWriteBoth(AgentConfig config, string password)
        {
            return CanWrite(config, password, config.ParkingPhase1Database) &&
                CanWrite(config, password, config.ParkingPhase2Database);
        }

        public static bool CanWrite(AgentConfig config, string password, string database)
        {
            Validate(config, password, database);
            using (var connection = new SqlConnection(ConnectionString(config, password, database)))
            {
                connection.Open();
                // 车辆登记、续期和注销仍走旧系统存储过程，以便维护下载队列和设备状态。
                var procedures = new[] { "AddIssue", "Palte_extend", "Up_PakIssue", "Add_Del_Plate", "Add_DownloadCard", "Add_Release", "Get_Download" };
                foreach (var procedure in procedures)
                {
                    using (var command = connection.CreateCommand())
                    {
                        command.CommandText = "SELECT HAS_PERMS_BY_NAME(@object, 'OBJECT', 'EXECUTE');";
                        command.Parameters.Add("@object", SqlDbType.NVarChar, 300).Value = "dbo." + procedure;
                        if (Convert.ToInt32(command.ExecuteScalar()) != 1) return false;
                    }
                }
                // 住户资料位于 Car_Issue.Owner_ID 关联表；该类资料没有对应旧系统存储过程，
                // 因此单独验证目标表 UPDATE 权限，网页只有两类权限都具备时才开放编辑。
                var ownerSource = FindOwnerSource(connection);
                if (ownerSource == null) return false;
                using (var command = connection.CreateCommand())
                {
                    command.CommandText = "SELECT HAS_PERMS_BY_NAME(@object, 'OBJECT', 'UPDATE');";
                    command.Parameters.Add("@object", SqlDbType.NVarChar, 300).Value = ownerSource.Schema + "." + ownerSource.Table;
                    if (Convert.ToInt32(command.ExecuteScalar()) != 1) return false;
                }
                return true;
            }
        }

        public static Dictionary<string, string> DescribeProcedures(AgentConfig config, string password, string database)
        {
            Validate(config, password, database);
            var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            using (var connection = new SqlConnection(ConnectionString(config, password, database)))
            {
                connection.Open();
                foreach (var procedure in RequiredProcedures)
                {
                    using (var command = connection.CreateCommand())
                    {
                        command.CommandText = @"
SELECT p.[name], TYPE_NAME(p.user_type_id), p.max_length, p.[precision], p.scale, p.is_output
FROM sys.parameters p
WHERE p.object_id = OBJECT_ID(@qualified)
ORDER BY p.parameter_id;";
                        command.Parameters.Add("@qualified", SqlDbType.NVarChar, 300).Value = "dbo." + procedure;
                        command.CommandTimeout = 10;
                        var parameters = new List<string>();
                        using (var reader = command.ExecuteReader())
                        {
                            while (reader.Read())
                            {
                                var value = reader.GetString(0) + " " + reader.GetString(1);
                                var length = reader.GetInt16(2);
                                if (length > 0) value += "(" + length + ")";
                                if (reader.GetBoolean(5)) value += " OUTPUT";
                                parameters.Add(value);
                            }
                        }
                        result[procedure] = parameters.Count == 0 ? "无参数，或当前账号无权查看定义" : String.Join(", ", parameters.ToArray());
                    }
                }
            }
            return result;
        }

        public static List<ParkingSearchRow> SearchBoth(AgentConfig config, string password, string term)
        {
            var plan = BuildSearchPlan(term);
            var rows = new List<ParkingSearchRow>();
            rows.AddRange(Search(config, password, config.ParkingPhase1Database, plan));
            rows.AddRange(Search(config, password, config.ParkingPhase2Database, plan));
            return rows;
        }

        // 按「车辆授权类型」（Car_Issue.Car_Brand，旧库有的拼成 Car_Beand）列出整张清单，只读。
        // 例：亲情车清册从旧库拉一份进 PMS。和 Search 同一套字段白名单和住户联表，但不限前 50 条（上限 3000）。
        public static List<ParkingSearchRow> ListByIdentityBoth(AgentConfig config, string password, string identity)
        {
            var value = String.IsNullOrWhiteSpace(identity) ? "" : identity.Trim();
            if (value.Length < 2 || value.Length > 20) throw new InvalidOperationException("车辆授权类型不正确");
            var rows = new List<ParkingSearchRow>();
            rows.AddRange(ListByIdentity(config, password, config.ParkingPhase1Database, value));
            rows.AddRange(ListByIdentity(config, password, config.ParkingPhase2Database, value));
            return rows;
        }

        private static List<ParkingSearchRow> ListByIdentity(AgentConfig config, string password, string database, string identity)
        {
            Validate(config, password, database);
            using (var connection = new SqlConnection(ConnectionString(config, password, database)))
            {
                connection.Open();
                if (!ObjectExists(connection, "Car_Issue", "U"))
                    throw new InvalidOperationException(database + " 中不存在 Car_Issue 表");
                var columns = LoadColumns(connection, "dbo", "Car_Issue");
                var identityColumn = columns.Find(delegate(ParkingColumn column)
                {
                    return String.Equals(column.Name, "Car_Brand", StringComparison.OrdinalIgnoreCase);
                }) ?? columns.Find(delegate(ParkingColumn column)
                {
                    return String.Equals(column.Name, "Car_Beand", StringComparison.OrdinalIgnoreCase);
                });
                if (identityColumn == null) throw new InvalidOperationException(database + " 的 Car_Issue 没有车辆授权类型字段");
                var ownerSource = FindOwnerSource(connection);
                var select = BuildParkingSelect(columns, ownerSource);
                var join = ownerSource == null ? "" : " LEFT JOIN " + QuoteName(ownerSource.Schema, ownerSource.Table) + " o WITH (NOLOCK) ON " +
                    "CONVERT(NVARCHAR(200), c.[Owner_ID]) = CONVERT(NVARCHAR(200), o." + QuoteColumn(ownerSource.KeyColumn) + ")";
                using (var command = connection.CreateCommand())
                {
                    command.Parameters.Add("@identity", SqlDbType.NVarChar, 60).Value = "%" + EscapeLike(identity) + "%";
                    command.CommandText = "SELECT TOP 3000 " + select + " FROM [dbo].[Car_Issue] c WITH (NOLOCK)" + join +
                        " WHERE CONVERT(NVARCHAR(200), c." + QuoteColumn(identityColumn.Name) + ") LIKE @identity ESCAPE N'~';";
                    command.CommandTimeout = 30;
                    var rows = new List<ParkingSearchRow>();
                    using (var reader = command.ExecuteReader(CommandBehavior.SequentialAccess))
                    {
                        while (reader.Read())
                        {
                            var fields = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                            for (var index = 0; index < reader.FieldCount && fields.Count < 60; index++)
                            {
                                if (reader.IsDBNull(index)) continue;
                                var cell = SafeValue(reader.GetValue(index));
                                if (cell != null) fields[reader.GetName(index)] = cell;
                            }
                            rows.Add(new ParkingSearchRow { database = database, fields = fields });
                        }
                    }
                    return DeduplicateRows(rows);
                }
            }
        }

        // 车牌进出流水只读一期/二期停车库的 dbo.Car_Out；不能把门禁卡库或旧网页视图当成停车来源。
        public static List<ParkingSearchRow> SearchMovementsBoth(AgentConfig config, string password, string movementPassword,
            string plate, string startDate, string endDate)
        {
            if (!Regex.IsMatch(plate ?? "", @"^[\u4e00-\u9fa5][A-Z][A-Z0-9]{5,6}$"))
                throw new InvalidOperationException("进出记录必须按完整车牌精确查询");
            DateTime start, end;
            if (!DateTime.TryParseExact(startDate, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out start) ||
                !DateTime.TryParseExact(endDate, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out end) ||
                end < start || (end - start).TotalDays > 30)
                throw new InvalidOperationException("进出记录日期范围不正确，最多查询连续 31 天");
            var rows = new List<ParkingSearchRow>();
            rows.AddRange(SearchMovements(config, password, plate, start, end.AddDays(1), true));
            rows.AddRange(SearchMovements(config, password, plate, start, end.AddDays(1), false));
            return rows.OrderByDescending(row => Convert.ToString(row.fields["outTime"] ?? row.fields["inTime"], CultureInfo.InvariantCulture))
                .Take(100).ToList();
        }

        // 金额报表只读一期/二期停车库；出场收费按 Car_Out.P_Shoufei 正数记录统计，
        // 不能据此推断支付平台到账，也不能仅凭该表确认收费车辆的业务分类。
        public static List<ParkingSearchRow> SearchFeeReport(AgentConfig config, string password, string movementPassword,
            string startDate, string endDate)
        {
            DateTime start, end;
            if (!DateTime.TryParseExact(startDate, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out start) ||
                !DateTime.TryParseExact(endDate, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out end) ||
                end < start || (end - start).TotalDays > 30)
                throw new InvalidOperationException("金额报表每次最多查询连续 31 天");
            var rows = new List<ParkingSearchRow>();
            foreach (var phase1 in new[] { true, false })
            {
                var label = phase1 ? "parking1" : "parking2";
                var parkingDatabase = phase1 ? config.ParkingPhase1Database : config.ParkingPhase2Database;
                Validate(config, password, parkingDatabase);
                using (var connection = new SqlConnection(ConnectionString(config, password, parkingDatabase)))
                {
                    connection.Open();
                    var dateColumn = FeeRenewalDateColumn(connection);
                    ReadFeeRows(connection, label, "renewal", "[dbo].[P_moneyKeep]", dateColumn,
                        "[P_money]", "[P_plate]", "[P_Admin]", " AND [type] = 5", start, end.AddDays(1), rows);
                    if (!ObjectExists(connection, "Car_Out", "U"))
                        throw new InvalidOperationException(label + " 中未找到 dbo.Car_Out 出场收费记录表");
                    var outColumns = LoadColumns(connection, "dbo", "Car_Out")
                        .Select(column => column.Name).ToArray();
                    foreach (var required in new[] { "out_Time", "P_Shoufei", "P_plate" })
                        if (!outColumns.Contains(required, StringComparer.OrdinalIgnoreCase))
                            throw new InvalidOperationException(label + ".dbo.Car_Out 缺少出场收费字段 " + required);
                    try
                    {
                        ReadFeeRows(connection, label, "temporary", ParkingExitFeeTable, ParkingExitFeeDate,
                            ParkingExitFeeAmount, "[P_plate]",
                            outColumns.Contains("Out_User", StringComparer.OrdinalIgnoreCase) ? "[Out_User]" : "NULL",
                            " AND [P_Shoufei] > 0", start, end.AddDays(1), rows);
                    }
                    catch (SqlException exception)
                    {
                        if (exception.Number == 208 || exception.Number == 229 || exception.Number == 207)
                            throw new InvalidOperationException(label + ".dbo.Car_Out 出场收费记录读取失败（SQL " + exception.Number + "）；请核对表字段与当前停车库账号的读取权限", exception);
                        throw;
                    }
                }
            }
            var daily = rows.Where(row => Convert.ToString(row.fields["kind"]) == "daily")
                .GroupBy(row => Convert.ToString(row.fields["category"]) + "|" + Convert.ToString(row.fields["day"]))
                .Select(group => new ParkingSearchRow { database = "both", fields = new Dictionary<string, object> {
                    { "kind", "daily" }, { "category", group.First().fields["category"] },
                    { "day", group.First().fields["day"] }, { "count", group.Sum(row => Convert.ToInt64(row.fields["count"])) },
                    { "amountCents", group.Sum(row => Convert.ToInt64(row.fields["amountCents"])) }
                } }).ToList();
            return rows.Where(row => Convert.ToString(row.fields["kind"]) == "summary").Concat(daily).ToList();
        }

        // 明细独立分页读取，不把“最近 30 条”当成报表口径。总笔数由同日期区间的汇总提供。
        internal static string ExitDueClass(IEnumerable<string> labels)
        {
            var value = labels.Select(label => (label ?? "").Trim()).FirstOrDefault(label => label.Contains("车"));
            return value == "临时车" || value == "亲情车" ? value : null;
        }

        // Use the exit record and its car-class dictionary. Registration history does not reclassify an exit.
        private static List<ParkingSearchRow> ReadExitDue(AgentConfig config, string password, string day, string endDay, int page, string phase)
        {
            DateTime start;
            if (day != endDay || page < 1 || page > 1000 ||
                !DateTime.TryParseExact(day, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out start))
                throw new InvalidOperationException("出场应收仅支持按日查询");
            var rows = new List<ParkingSearchRow>();
            var totals = new List<ParkingSearchRow>();
            if (phase != null && phase != "parking1" && phase != "parking2") throw new InvalidOperationException("停车库无效");
            foreach (var label in phase == null ? new[] { "parking1", "parking2" } : new[] { phase })
            {
                var database = label == "parking1" ? config.ParkingPhase1Database : config.ParkingPhase2Database;
                Validate(config, password, database);
                using (var connection = new SqlConnection(ConnectionString(config, password, database)))
                {
                    connection.Open();
                    var columns = LoadColumns(connection, "dbo", "Car_Out");
                    var names = new[] { "Car_Brand", "Car_Beand", "车类", "车辆类型", "Car_Lei" }
                        .Where(name => columns.Any(c => c.Searchable && String.Equals(c.Name, name, StringComparison.OrdinalIgnoreCase))).ToArray();
                    var numericClass = columns.Any(c => !c.Searchable && c.Name.Equals("Car_Lei", StringComparison.OrdinalIgnoreCase));
                    if (!numericClass && names.Length == 0) throw new InvalidOperationException(label + " 出场记录缺少可识别的历史车类字段，请核对现场报表映射");
                    using (var command = connection.CreateCommand())
                    {
                        command.CommandTimeout = 30;
                        var note = columns.Any(c => String.Equals(c.Name, "P_note", StringComparison.OrdinalIgnoreCase)) ? "[P_note]" : "NULL";
                        var classFields = numericClass ? "dict.l_name" : String.Join(",", names.Select(name => "o.[" + name + "]").ToArray());
                        var joins = numericClass ? " LEFT JOIN dbo.P_lei dict ON dict.l_id=o.Car_Lei" : "";
                        command.CommandText = "SELECT o.out_Time,o.P_plate,o.Int_Time,CONVERT(decimal(18,2),o.P_Shoufei)," +
                            note + "," + classFields + " FROM dbo.Car_Out o " + joins +
                            " WHERE o.out_Time>=@start AND o.out_Time<@end AND o.P_Shoufei>0" +
                            " ORDER BY o.out_Time DESC,o.P_plate DESC,o.Int_Time DESC,o.P_Shoufei DESC,o.P_out_image DESC";
                        command.Parameters.Add("@start", SqlDbType.DateTime).Value = start;
                        command.Parameters.Add("@end", SqlDbType.DateTime).Value = start.AddDays(1);
                        long count = 0;
                        decimal amount = 0;
                        using (var reader = command.ExecuteReader())
                        {
                            while (reader.Read())
                            {
                                var fee = reader.GetDecimal(3);
                                if (fee <= 0) continue;
                                var vehicleClass = ExitDueClass(Enumerable.Range(5, numericClass ? 1 : names.Length)
                                    .Select(i => Convert.ToString(reader[i])));
                                if (vehicleClass == null) continue;
                                count++;
                                amount += fee;
                                if (count > page * 20) continue;
                                var row = FeeRow(label, "detail", "exit_due", day, reader.GetDateTime(0).ToString("yyyy-MM-dd HH:mm:ss"),
                                    Convert.ToString(reader[1]), null, 1, fee);
                                row.fields["vehicleClass"] = vehicleClass;
                                row.fields["remark"] = reader.IsDBNull(4) ? null : Convert.ToString(reader[4]);
                                row.fields["enteredAt"] = reader.IsDBNull(2) ? null : reader.GetDateTime(2).ToString("yyyy-MM-dd HH:mm:ss");
                                rows.Add(row);
                            }
                        }
                        totals.Add(FeeRow(label, "summary", "exit_due", day, null, null, null, count, amount));
                    }
                }
            }
            totals.AddRange(rows.OrderByDescending(r => (string)r.fields["occurredAt"], StringComparer.Ordinal)
                .ThenBy(r => r.database, StringComparer.Ordinal).Skip((page - 1) * 20).Take(20));
            return totals;
        }

        public static List<ParkingSearchRow> SearchFeeDetail(AgentConfig config, string password,
            string startDate, string endDate, string category, int page, string phase = null)
        {
            if (category == "exit_due") return ReadExitDue(config, password, startDate, endDate, page, phase);
            DateTime start, end;
            if ((category != "renewal" && category != "temporary") || page < 1 || page > 1000 ||
                !DateTime.TryParseExact(startDate, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out start) ||
                !DateTime.TryParseExact(endDate, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out end) ||
                end < start || (end - start).TotalDays > 30)
                throw new InvalidOperationException("金额明细查询条件不正确");
            var rows = new List<ParkingSearchRow>();
            var take = checked(page * 50);
            foreach (var phase1 in new[] { true, false })
            {
                var label = phase1 ? "parking1" : "parking2";
                var database = phase1 ? config.ParkingPhase1Database : config.ParkingPhase2Database;
                Validate(config, password, database);
                using (var connection = new SqlConnection(ConnectionString(config, password, database)))
                {
                    connection.Open();
                    var table = category == "renewal" ? "[dbo].[P_moneyKeep]" : ParkingExitFeeTable;
                    var dateColumn = category == "renewal" ? FeeRenewalDateColumn(connection) : ParkingExitFeeDate;
                    var amountColumn = category == "renewal" ? "[P_money]" : ParkingExitFeeAmount;
                    var operatorColumn = category == "renewal" ? "[P_Admin]" :
                        LoadColumns(connection, "dbo", "Car_Out").Any(column => column.Name.Equals("Out_User", StringComparison.OrdinalIgnoreCase))
                            ? "[Out_User]" : "NULL";
                    var filter = category == "renewal" ? " AND [type] = 5" : " AND [P_Shoufei] > 0";
                    using (var command = connection.CreateCommand())
                    {
                        command.CommandTimeout = 60;
                        command.CommandText = "SELECT TOP (@take) " + dateColumn + ", [P_plate], " + operatorColumn +
                            ", CONVERT(decimal(18,2), " + amountColumn + ") FROM " + table +
                            " WHERE " + dateColumn + " >= @start AND " + dateColumn + " < @end" + filter +
                            " ORDER BY " + dateColumn + " DESC, [P_plate] DESC, " + amountColumn + " DESC";
                        command.Parameters.Add("@take", SqlDbType.Int).Value = take;
                        command.Parameters.Add("@start", SqlDbType.DateTime).Value = start;
                        command.Parameters.Add("@end", SqlDbType.DateTime).Value = end.AddDays(1);
                        using (var reader = command.ExecuteReader())
                            while (reader.Read()) rows.Add(FeeRow(label, "detail", category, null,
                                reader[0] == DBNull.Value ? null : Convert.ToDateTime(reader[0]).ToString("yyyy-MM-dd HH:mm:ss"),
                                reader[1] == DBNull.Value ? null : Convert.ToString(reader[1]),
                                reader[2] == DBNull.Value ? null : Convert.ToString(reader[2]), 1, Convert.ToDecimal(reader[3])));
                    }
                }
            }
            return rows.OrderByDescending(row => Convert.ToString(row.fields["occurredAt"]))
                .ThenByDescending(row => Convert.ToString(row.fields["plate"]))
                .ThenBy(row => row.database).Skip((page - 1) * 50).Take(50).ToList();
        }

        private static string FeeRenewalDateColumn(SqlConnection connection)
        {
            var columns = new List<string>();
            using (var command = connection.CreateCommand())
            {
                command.CommandText = @"SELECT c.name FROM sys.columns c JOIN sys.types t ON t.user_type_id=c.user_type_id
WHERE c.object_id=OBJECT_ID('dbo.P_moneyKeep') AND t.name IN ('datetime','smalldatetime','date','datetime2');";
                using (var reader = command.ExecuteReader()) while (reader.Read()) columns.Add(reader.GetString(0));
            }
            if (columns.Count == 0) throw new InvalidOperationException("P_moneyKeep 不存在，或没有可识别的续期操作时间字段");
            var preferred = new[] { "P_Date", "P_Time", "P_CreateTime", "CreateTime", "AddTime", "Time", "Date" };
            var chosen = preferred.Select(name => columns.FirstOrDefault(column => column.Equals(name, StringComparison.OrdinalIgnoreCase)))
                .FirstOrDefault(column => column != null);
            if (chosen == null && columns.Count == 1) chosen = columns[0];
            if (chosen == null) throw new InvalidOperationException("P_moneyKeep 有多个日期字段，无法确定续期操作时间；请核对旧库表结构");
            return "[" + chosen.Replace("]", "]]" ) + "]";
        }

        private static void ReadFeeRows(SqlConnection connection, string database, string category, string table,
            string dateColumn, string amountColumn, string plateColumn, string operatorColumn, string extraFilter,
            DateTime start, DateTime endExclusive, List<ParkingSearchRow> rows)
        {
            var where = dateColumn + " >= @start AND " + dateColumn + " < @end" + extraFilter;
            var money = "CONVERT(decimal(18,2), " + amountColumn + ")";
            using (var command = connection.CreateCommand())
            {
                command.CommandTimeout = 30;
                command.CommandText = "SELECT COUNT_BIG(*), COALESCE(SUM(" + money + "),0) FROM " + table + " WHERE " + where;
                command.Parameters.Add("@start", SqlDbType.DateTime).Value = start;
                command.Parameters.Add("@end", SqlDbType.DateTime).Value = endExclusive;
                using (var reader = command.ExecuteReader())
                {
                    reader.Read();
                    rows.Add(FeeRow(database, "summary", category, null, null, null, null,
                        Convert.ToInt64(reader[0]), Convert.ToDecimal(reader[1])));
                }
                command.CommandText = "SELECT CONVERT(varchar(10)," + dateColumn + ",120), COUNT_BIG(*), COALESCE(SUM(" + money + "),0) FROM " + table +
                    " WHERE " + where + " GROUP BY CONVERT(varchar(10)," + dateColumn + ",120)";
                using (var reader = command.ExecuteReader())
                    while (reader.Read()) rows.Add(FeeRow(database, "daily", category, Convert.ToString(reader[0]),
                        null, null, null, Convert.ToInt64(reader[1]), Convert.ToDecimal(reader[2])));
            }
        }

        private static ParkingSearchRow FeeRow(string database, string kind, string category, string day,
            string occurredAt, string plate, string operatorName, long count, decimal amount)
        {
            return new ParkingSearchRow { database = database, fields = new Dictionary<string, object> {
                { "kind", kind }, { "category", category }, { "day", day }, { "occurredAt", occurredAt },
                { "plate", plate }, { "operator", operatorName }, { "count", count },
                { "amountCents", decimal.ToInt64(decimal.Round(amount * 100m, 0, MidpointRounding.AwayFromZero)) }
            } };
        }

        private static List<ParkingSearchRow> SearchMovements(AgentConfig config, string password,
            string plate, DateTime start, DateTime endExclusive, bool phase1)
        {
            var databaseLabel = phase1 ? "parking1" : "parking2";
            var database = phase1 ? config.ParkingPhase1Database : config.ParkingPhase2Database;
            Validate(config, password, database);
            using (var connection = new SqlConnection(ConnectionString(config, password, database)))
            {
                connection.Open();
                if (!ObjectExists(connection, "Car_Out", "U"))
                    throw new InvalidOperationException(databaseLabel + " 中未找到 dbo.Car_Out 进出记录表，请核对该库的实际表结构");
                var columns = LoadColumns(connection, "dbo", "Car_Out")
                    .Select(column => column.Name).ToArray();
                foreach (var required in new[] { "P_plate", "Int_Time", "out_Time" })
                    if (!columns.Contains(required, StringComparer.OrdinalIgnoreCase))
                        throw new InvalidOperationException(databaseLabel + ".dbo.Car_Out 缺少进出记录字段 " + required);
                using (var command = CreateMovementCommand(connection, plate, start, endExclusive,
                    columns.Contains("P_InPakname", StringComparer.OrdinalIgnoreCase),
                    columns.Contains("P_OutPakname", StringComparer.OrdinalIgnoreCase)))
                {
                    try
                    {
                        using (var reader = command.ExecuteReader()) return ReadMovementRows(reader, databaseLabel);
                    }
                    catch (SqlException exception)
                    {
                        if (exception.Number == 208 || exception.Number == 207 || exception.Number == 229)
                            throw new InvalidOperationException(databaseLabel + ".dbo.Car_Out 进出记录读取失败（SQL " + exception.Number + "）；请核对表字段与当前停车库账号的读取权限", exception);
                        throw;
                    }
                }
            }
        }

        internal static SqlCommand CreateMovementCommand(SqlConnection connection, string plate, DateTime start,
            DateTime endExclusive, bool hasInGate, bool hasOutGate)
        {
            var command = connection.CreateCommand();
            command.CommandTimeout = 15;
            command.CommandText = "SELECT TOP (50) [P_plate], [Int_Time], [out_Time], " +
                (hasInGate ? "[P_InPakname]" : "CAST(NULL AS NVARCHAR(100))") + " AS [P_InPakname], " +
                (hasOutGate ? "[P_OutPakname]" : "CAST(NULL AS NVARCHAR(100))") + @" AS [P_OutPakname]
FROM [dbo].[Car_Out]
WHERE [P_plate] = @plate AND (([Int_Time] >= @start AND [Int_Time] < @end)
    OR ([out_Time] >= @start AND [out_Time] < @end))
ORDER BY COALESCE([out_Time], [Int_Time]) DESC;";
            command.Parameters.Add("@plate", SqlDbType.VarChar, 50).Value = plate;
            command.Parameters.Add("@start", SqlDbType.DateTime).Value = start;
            command.Parameters.Add("@end", SqlDbType.DateTime).Value = endExclusive;
            return command;
        }

        internal static List<ParkingSearchRow> ReadMovementRows(System.Data.IDataReader reader, string databaseLabel)
        {
            var rows = new List<ParkingSearchRow>();
            while (reader.Read())
            {
                var fields = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase) {
                    { "carNo", Convert.ToString(reader["P_plate"]).Trim().ToUpperInvariant() },
                    { "cardTypeName", null },
                    { "personName", null },
                    { "inTime", reader["Int_Time"] == DBNull.Value ? null : Convert.ToDateTime(reader["Int_Time"]).ToString("yyyy-MM-dd HH:mm:ss") },
                    { "outTime", reader["out_Time"] == DBNull.Value ? null : Convert.ToDateTime(reader["out_Time"]).ToString("yyyy-MM-dd HH:mm:ss") },
                    { "inGate", reader["P_InPakname"] == DBNull.Value ? null : Convert.ToString(reader["P_InPakname"]) },
                    { "outGate", reader["P_OutPakname"] == DBNull.Value ? null : Convert.ToString(reader["P_OutPakname"]) }
                };
                rows.Add(new ParkingSearchRow { database = databaseLabel, fields = fields });
            }
            return rows;
        }

        public static List<ParkingSearchRow> Search(AgentConfig config, string password, string database, string term)
        {
            return Search(config, password, database, BuildSearchPlan(term));
        }

        private static List<ParkingSearchRow> Search(AgentConfig config, string password, string database, ParkingSearchPlan plan)
        {
            Validate(config, password, database);
            // 用户输入完整弄号时，只查询对应停车库；同时允许该库的 P_Owner.owner_Name
            // 省略弄号（例如 parking1 的 12/101 等同于 198/12/101）。
            if (!SearchAppliesToDatabase(plan, database, config.ParkingPhase1Database, config.ParkingPhase2Database))
                return new List<ParkingSearchRow>();
            using (var connection = new SqlConnection(ConnectionString(config, password, database)))
            {
                connection.Open();
                if (!ObjectExists(connection, "Car_Issue", "U"))
                    throw new InvalidOperationException(database + " 中不存在 Car_Issue 表");
                var columns = LoadColumns(connection, "dbo", "Car_Issue");
                var searchable = columns.FindAll(delegate(ParkingColumn column) { return column.Searchable; });
                var ownerSource = FindOwnerSource(connection);
                var ownerSearchable = ownerSource == null
                    ? new List<ParkingColumn>()
                    : ownerSource.Columns.FindAll(delegate(ParkingColumn column) { return column.Searchable; });
                if (searchable.Count + ownerSearchable.Count > 40)
                {
                    var ownerLimit = Math.Max(0, 40 - searchable.Count);
                    if (ownerSearchable.Count > ownerLimit)
                        ownerSearchable.RemoveRange(ownerLimit, ownerSearchable.Count - ownerLimit);
                }
                if (searchable.Count == 0 && ownerSearchable.Count == 0)
                    throw new InvalidOperationException(database + " 的 Car_Issue 没有可查询的文本字段");

                var targetColumns = SearchColumns(plan.Kind, searchable, ownerSearchable);
                if (targetColumns.Count == 0)
                    throw new InvalidOperationException(database + " 没有适合“" + SearchKindLabel(plan.Kind) + "”查询的字段");
                using (var command = connection.CreateCommand())
                {
                    var predicates = new List<string>();
                    for (var valueIndex = 0; valueIndex < plan.Patterns.Count; valueIndex++)
                    {
                        var parameterName = "@term" + valueIndex;
                        command.Parameters.Add(parameterName, SqlDbType.NVarChar, 200).Value = plan.Patterns[valueIndex];
                        foreach (var target in targetColumns)
                        {
                            var expr = "CONVERT(NVARCHAR(4000), " + target.Alias + "." + QuoteColumn(target.Column.Name) + ")";
                            if (plan.Kind == ParkingSearchKind.House)
                                expr = "REPLACE(REPLACE(" + expr + ", N' ', N''), N'　', N'')";
                            predicates.Add(expr + " LIKE " + parameterName + " ESCAPE N'~'");
                        }
                    }
                    // 只返回停车页面真正需要的字段。旧版使用 `c.*` 后再追加住户字段，
                    // 读结果时的字段上限会把 Owner__owner_Name / Owner__owner_Tel 截掉，
                    // 于是明明能联表的房号和电话在上传前就丢了。
                    var select = BuildParkingSelect(columns, ownerSource);
                    var join = "";
                    if (ownerSource != null)
                    {
                        join = " LEFT JOIN " + QuoteName(ownerSource.Schema, ownerSource.Table) + " o WITH (NOLOCK) ON " +
                            "CONVERT(NVARCHAR(200), c.[Owner_ID]) = CONVERT(NVARCHAR(200), o." + QuoteColumn(ownerSource.KeyColumn) + ")";
                    }
                    command.CommandText = (plan.Kind == ParkingSearchKind.House ? "SELECT " : "SELECT TOP 50 ") + select + " FROM [dbo].[Car_Issue] c WITH (NOLOCK)" + join +
                        " WHERE " + String.Join(" OR ", predicates.ToArray()) + ";";
                    command.CommandTimeout = 15;
                    var rows = new List<ParkingSearchRow>();
                    using (var reader = command.ExecuteReader(CommandBehavior.SequentialAccess))
                    {
                        while (reader.Read())
                        {
                            var fields = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                            for (var index = 0; index < reader.FieldCount && fields.Count < 60; index++)
                            {
                                if (reader.IsDBNull(index)) continue;
                                var value = SafeValue(reader.GetValue(index));
                                if (value != null) fields[reader.GetName(index)] = value;
                            }
                            if (plan.Kind == ParkingSearchKind.House && !targetColumns.Any(target =>
                                MatchesHouse(plan, Value(fields, "Owner__" + target.Column.Name)))) continue;
                            rows.Add(new ParkingSearchRow { database = database, fields = fields });
                            if (rows.Count == 50) break;
                        }
                    }
                    // 住户表偶尔存在同一 UserID 的历史重复行，LEFT JOIN 会把同一辆车展开成多张完全相同的卡片。
                    // 以旧库车辆主键去重，并合并重复行里各自不为空的住户字段，既不丢真实多卡记录，也不重复展示同一条车牌。
                    rows = DeduplicateRows(rows);
                    var includeHistory = plan.Kind == ParkingSearchKind.Plate && rows.Count <= 4;
                    AttachPlateChangeTimes(connection, rows, includeHistory);
                    if (includeHistory) AttachRenewalHistory(connection, rows);
                    if (includeHistory && String.Equals(database, config.ParkingPhase2Database, StringComparison.OrdinalIgnoreCase))
                    {
                        foreach (var row in rows.Where(r => Value(r.fields, "P_plate") == plan.ExactPlate))
                            AttachCameraReceipts(connection, row, "parking2");
                    }
                    if (includeHistory && String.Equals(database, config.ParkingPhase1Database, StringComparison.OrdinalIgnoreCase))
                    {
                        foreach (var row in rows.Where(r => Value(r.fields, "P_plate") == plan.ExactPlate))
                        {
                            AttachPhaseOneDownloadDetails(connection, row);
                            AttachCameraReceipts(connection, row, "parking1");
                        }
                    }
                    return rows;
                }
            }
        }

        // A single read-only snapshot. No repair procedure or download-bit update here.
        internal const string ReceiptSql = @"
SELECT m.n, v.P_Effective, v.P_Download, v.End_Time,
  q.Car_Zt,q.D_State,
  CASE WHEN (v.Car_Zt=1 OR (v.Car_Zt=0 AND q.Car_Zt=0 AND q.D_State=0)) AND v.Car_Lei=q.Car_Type AND q.D_Stratime=v.Sart_Time AND q.D_Endtime=v.End_Time
    AND LEFT(q.Car_ID,2)<>'DE' AND c.Card_IC=q.Car_ID
    AND r.Pak_Status=1 AND r.Pak_ID=mapping.park AND r.Pak_CoedID=mapping.code AND mapping.cnt=1
    THEN 1 ELSE 0 END AS matched, q.Download_ID
FROM dbo.Car_Issue v
CROSS JOIN (SELECT 5 n UNION ALL SELECT 7 UNION ALL SELECT 9 UNION ALL SELECT 11 UNION ALL SELECT 13 UNION ALL SELECT 15 UNION ALL SELECT 17 UNION ALL SELECT 19 UNION ALL SELECT 21) m
LEFT JOIN dbo.Card_temp c ON c.Card_ID=v.Car_ID
LEFT JOIN dbo.Car_Download q ON q.Plate=v.P_plate AND q.Download_ID=m.n
-- Multiple workstations can supply the same release. Only collapse identical
-- release facts, never distinct permissions, card bindings or queue records.
LEFT JOIN (SELECT DISTINCT Pak_plate,Pak_Release,Pak_ID,Pak_CoedID,Pak_Status
           FROM dbo.Car_Release WHERE Pak_plate=@plate) r
  ON r.Pak_plate=v.P_plate AND r.Pak_Release=m.n
OUTER APPLY (SELECT COUNT(*) cnt, MIN(d.park) park, MIN(d.code) code FROM
  (SELECT DISTINCT pc.Pak_ID park,s.P_ID-1 code FROM dbo.P_System s JOIN dbo.P_syscom pc ON pc.PakUser=s.P_userID WHERE s.K_ID=m.n) d) mapping
WHERE v.P_id=@issue AND v.P_plate=@plate AND SUBSTRING(@scope,m.n,1)='1'";

        internal static string ReceiptState(bool matches, int queue, int state, bool marked)
        {
            if (!matches) return "mismatch";
            if (queue == 0 && state == 0) return marked ? "confirmed" : "unverified";
            if (queue != 1 || state < 0) return "unknown";
            return state >= 3 ? "failed" : "pending";
        }

        private static Dictionary<int, string> ReadReceipts(SqlConnection connection, SqlTransaction transaction,
            string plate, string issue, string effective, string endDate, string scope=null)
        {
            var states = new Dictionary<int, string>();
            using (var cmd = connection.CreateCommand())
            {
                cmd.Transaction = transaction;
                cmd.CommandTimeout = 5;
                cmd.CommandText = ReceiptSql;
                Add(cmd,"@scope",SqlDbType.VarChar,256,scope ?? effective);
                Add(cmd, "@plate", SqlDbType.VarChar, 50, plate);
                Add(cmd, "@issue", SqlDbType.Int, 0, Int32.Parse(issue, CultureInfo.InvariantCulture));
                using (var reader = cmd.ExecuteReader())
                while (reader.Read())
                {
                    var machine = reader.GetInt32(0);
                    var bits = Convert.ToString(reader[2]);
                    if (states.ContainsKey(machine) || effective != Convert.ToString(reader[1]) ||
                        endDate != SqlDay(reader[3]) || bits.Length != effective.Length || bits.Any(b => b != '0' && b != '1'))
                    {
                        states[machine] = "mismatch";
                        continue;
                    }
                    states[machine] = reader.IsDBNull(7) ? "missing" : ReceiptState(reader.GetInt32(6) == 1,
                        reader.IsDBNull(4) ? -1 : Convert.ToInt32(reader[4]),
                        reader.IsDBNull(5) ? -1 : Convert.ToInt32(reader[5]), bits[machine - 1] == '1');
                }
            }
            return states;
        }

        private static void AttachCameraReceipts(SqlConnection connection, ParkingSearchRow row, string database)
        {
            var fields = row.fields;
            try
            {
                var end = Value(fields, "End_Time") ?? "";
                var issue = Value(fields, "P_id");
                int id;
                if (end.Length < 10 || !Int32.TryParse(issue, out id)) return;
                var plate=Value(fields,"P_plate");
                var bits=Value(fields,"P_Effective") ?? "";
                if(bits.Length!=256 || bits==ZeroBits()) return;
                var mapped=MappedCameras(connection,null,database,plate,bits,Value(fields,"P_Download"));
                var scope=ZeroBits().ToCharArray();
                foreach(var n in mapped) scope[n-1]='1';
                var receipts = ReadReceipts(connection,null,plate,issue,bits,end.Substring(0,10),new String(scope));
                foreach (var item in receipts) fields["PmsMeta__Device" + item.Key] = item.Value;
                if (receipts.Count>0)
                {
                    try
                    {
                        var start=Convert.ToDateTime(fields["Sart_Time"],CultureInfo.InvariantCulture);
                        var finish=Convert.ToDateTime(fields["End_Time"],CultureInfo.InvariantCulture);
                        var probes=ProbeCameras(receipts.Keys.Intersect(mapped),n=>CameraSdk.Matches(n,plate,start,finish));
                        var snapshot=ReadBindingVehicle(connection,null,plate);
                        CheckCameraSnapshot(snapshot,issue,bits,start,finish,true);
                        if(Value(snapshot,"P_Download")!=Value(fields,"P_Download") ||
                           !mapped.SequenceEqual(MappedCameras(connection,null,database,plate,bits,Value(snapshot,"P_Download"))))
                            throw new InvalidOperationException("授权已变化，请重新查询");
                        foreach(var item in receipts)
                        {
                            string status;
                            if (!probes.TryGetValue(item.Key,out status)) status="unknown";
                            fields["PmsMeta__Camera"+item.Key]=status;
                            if(item.Value=="confirmed") fields["PmsMeta__Device"+item.Key]=status;
                        }
                    }
                    catch (Exception)
                    {
                        foreach(var item in receipts.Where(r=>r.Value=="confirmed"))
                            fields["PmsMeta__Device"+item.Key]="unknown";
                    }
                }
                fields["PmsMeta__DeviceRead"] = "v1";
            }
            catch (SqlException error) { fields["PmsMeta__DeviceRead"] = "SQL " + error.Number; }
            catch (InvalidOperationException) { fields["PmsMeta__DeviceRead"] = "configuration"; }
        }

        private static void AttachPhaseOneDownloadDetails(SqlConnection connection, ParkingSearchRow row)
        {
            // Read the vendor queue only for an exact plate lookup. Keep a schema or permission
            // failure distinguishable from an empty queue, without losing the vehicle result.
            var details = new Dictionary<int, List<string>> { { 5, new List<string>() }, { 7, new List<string>() } };
            try
            {
                using (var command = connection.CreateCommand())
                {
                    command.CommandTimeout = 4;
                    command.CommandText = @"SELECT q.Download_ID,q.Car_Zt,q.D_State,
CASE WHEN EXISTS (SELECT 1 FROM dbo.Card_temp c WHERE c.Card_ID=v.Car_ID AND c.Card_IC=q.Car_ID) THEN 1 ELSE 0 END,
CASE WHEN q.Car_ID=v.Car_ID THEN 1 ELSE 0 END,COUNT(*) OVER(PARTITION BY q.Download_ID)
FROM dbo.Car_Download q INNER JOIN dbo.Car_Issue v ON v.P_plate=q.Plate AND v.P_id=@issue
WHERE q.Plate=@plate AND q.Download_ID IN (5,7)
ORDER BY q.Download_ID,q.Car_Zt,q.D_State,q.Car_ID";
                    Add(command, "@plate", SqlDbType.VarChar, 50, Value(row.fields, "P_plate"));
                    Add(command, "@issue", SqlDbType.Int, 0, Convert.ToInt32(row.fields["P_id"], CultureInfo.InvariantCulture));
                    using (var reader = command.ExecuteReader())
                        while (reader.Read())
                        {
                            var list = details[Convert.ToInt32(reader[0])];
                            if (list.Count == 0) list.Add("rows=" + reader[5]);
                            if (list.Count <= 3) list.Add(String.Format(CultureInfo.InvariantCulture,
                                "Car_Zt={0},D_State={1},mappedCard={2},issueCard={3}",
                                reader.IsDBNull(1) ? "NULL" : reader[1], reader.IsDBNull(2) ? "NULL" : reader[2], reader[3], reader[4]));
                        }
                }
                foreach (var item in details)
                    row.fields["PmsMeta__DownloadMachine" + item.Key] = item.Value.Count == 0 ? "rows=0" : String.Join(" | ", item.Value.ToArray());
            }
            catch (SqlException error)
            {
                row.fields["PmsMeta__DownloadQueryError"] = "SQL " + error.Number.ToString(CultureInfo.InvariantCulture);
            }
        }

        private static string BuildParkingSelect(List<ParkingColumn> issueColumns, ParkingOwnerSource ownerSource)
        {
            var parts = new List<string>();

            // 住户字段排在最前，且只带能用于房号、电话和关联的字段。
            if (ownerSource != null)
            {
                var ownerColumns = ownerSource.Columns
                    .OrderByDescending(delegate(ParkingColumn column) { return ParkingOwnerOutputScore(column.Name, ownerSource.KeyColumn); })
                    .ThenBy(delegate(ParkingColumn column) { return column.Name; }, StringComparer.OrdinalIgnoreCase)
                    .Take(20);
                foreach (var column in ownerColumns)
                    parts.Add("o." + QuoteColumn(column.Name) + " AS " + QuoteColumn("Owner__" + column.Name));
            }

            // 车辆字段也按页面用途排序，避免旧库 Car_Issue 增加无关字段后再次挤掉关键值。
            var issueOutput = issueColumns
                .OrderByDescending(delegate(ParkingColumn column) { return ParkingVehicleOutputScore(column.Name); })
                .ThenBy(delegate(ParkingColumn column) { return column.Name; }, StringComparer.OrdinalIgnoreCase)
                .Take(25);
            foreach (var column in issueOutput)
                parts.Add("c." + QuoteColumn(column.Name));

            if (parts.Count == 0) throw new InvalidOperationException("Car_Issue 没有可返回的字段");
            return String.Join(", ", parts.ToArray());
        }

        private static int ParkingVehicleOutputScore(string column)
        {
            var normalized = NormalizeName(column);
            if (normalized == "pid" || normalized == "issueid" || normalized == "carid") return 200;
            if (normalized == "ownerid" || normalized == "userid") return 190;
            if (normalized == "pplate" || normalized == "plate" || normalized.Contains("plateno") ||
                normalized.Contains("carno") || normalized.Contains("carnumber") || normalized.Contains("license")) return 180;
            if (normalized == "peffective" || normalized == "pdownload" || normalized == "carzt" || normalized == "endtime") return 170;
            if (normalized == "pnote" || normalized.Contains("remark") || normalized.Contains("note") || normalized.Contains("备注")) return 160;
            if (normalized.Contains("carbeand") || normalized.Contains("carbrand") || normalized.Contains("identity") ||
                normalized.Contains("usertype") || normalized.Contains("carlei") || normalized.Contains("车辆") || normalized.Contains("性质")) return 150;
            if (normalized.Contains("enddate") || normalized.Contains("expire") || normalized.Contains("expiry") ||
                normalized.Contains("validto") || normalized.Contains("deadline") || normalized.Contains("overdate") || normalized.Contains("到期")) return 140;
            if (normalized.Contains("parkno") || normalized.Contains("parking") || normalized.Contains("space") ||
                normalized.Contains("berth") || normalized.Contains("garage") || normalized.Contains("车位") || normalized.Contains("地库")) return 130;
            if (normalized.Contains("start") || normalized.Contains("begin") || normalized.Contains("time") || normalized.Contains("date")) return 100;
            return 0;
        }

        private static int ParkingOwnerOutputScore(string column, string keyColumn)
        {
            var normalized = NormalizeName(column);
            if (String.Equals(normalized, NormalizeName(keyColumn), StringComparison.OrdinalIgnoreCase)) return 220;
            if (normalized == "ownername" || normalized.Contains("owneradd") || normalized.Contains("owneraddress") ||
                normalized.Contains("room") || normalized.Contains("house") || normalized.Contains("address") ||
                normalized.Contains("房号") || normalized.Contains("地址")) return 200;
            if (normalized.Contains("tel") || normalized.Contains("phone") || normalized.Contains("mobile") ||
                normalized.Contains("电话") || normalized.Contains("手机")) return 190;
            if (normalized.Contains("name") || normalized.Contains("姓名") || normalized.Contains("业主")) return 150;
            if (normalized.Contains("note") || normalized.Contains("remark") || normalized.Contains("备注")) return 120;
            return 0;
        }

        private static List<ParkingSearchRow> DeduplicateRows(List<ParkingSearchRow> rows)
        {
            var result = new List<ParkingSearchRow>();
            var byKey = new Dictionary<string, ParkingSearchRow>(StringComparer.OrdinalIgnoreCase);
            foreach (var row in rows)
            {
                var key = RowIdentity(row);
                ParkingSearchRow existing;
                if (!byKey.TryGetValue(key, out existing))
                {
                    byKey[key] = row;
                    result.Add(row);
                    continue;
                }

                foreach (var pair in row.fields)
                {
                    object current;
                    if (!existing.fields.TryGetValue(pair.Key, out current) ||
                        current == null || String.IsNullOrWhiteSpace(Convert.ToString(current, CultureInfo.InvariantCulture)))
                        existing.fields[pair.Key] = pair.Value;
                }
            }
            return result;
        }

        internal static List<ParkingSearchRow> DeduplicateRowsForTest(List<ParkingSearchRow> rows)
        {
            return DeduplicateRows(rows);
        }

        private static string RowIdentity(ParkingSearchRow row)
        {
            object value;
            if (TryField(row.fields, new[] { "p_id", "pid", "issue_id", "issueid", "car_id", "carid" }, out value) && value != null)
            {
                var id = Convert.ToString(value, CultureInfo.InvariantCulture);
                if (!String.IsNullOrWhiteSpace(id) && !Regex.IsMatch(id, "^0+$"))
                    return row.database + ":id:" + id.Trim();
            }

            var parts = new[] {
                FieldForIdentity(row.fields, new[] { "p_plate", "pplate", "plate", "carno", "carcode", "carnumber" }),
                FieldForIdentity(row.fields, new[] { "owner_id", "ownerid" }),
                FieldForIdentity(row.fields, new[] { "start_time", "starttime", "sart_time", "p_start" }),
                FieldForIdentity(row.fields, new[] { "end_time", "endtime", "enddate", "expiredate" }),
                FieldForIdentity(row.fields, new[] { "p_effective", "peffective" }),
                FieldForIdentity(row.fields, new[] { "p_download", "pdownload" }),
                FieldForIdentity(row.fields, new[] { "car_id", "carid", "card_id", "cardid" }),
            };
            return row.database + ":snapshot:" + String.Join("|", parts);
        }

        private static string FieldForIdentity(Dictionary<string, object> fields, string[] aliases)
        {
            object value;
            return TryField(fields, aliases, out value) && value != null
                ? Convert.ToString(value, CultureInfo.InvariantCulture).Trim().ToUpperInvariant()
                : "";
        }

        public static ParkingOwnerValues UpdateOwner(AgentConfig config, string password, ParkingOwnerUpdateTask task)
        {
            if (task == null) throw new InvalidOperationException("住户更新任务为空");
            Validate(config, password, task.database);
            if (!String.Equals(task.database, config.ParkingPhase1Database, StringComparison.OrdinalIgnoreCase) &&
                !String.Equals(task.database, config.ParkingPhase2Database, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("任务指定的停车数据库不在本机配置中");
            if (String.IsNullOrWhiteSpace(task.externalOwnerId))
                throw new InvalidOperationException("旧停车系统住户编号为空");

            using (var connection = new SqlConnection(ConnectionString(config, password, task.database)))
            {
                connection.Open();
                var source = FindOwnerSource(connection);
                if (source == null) throw new InvalidOperationException(task.database + " 未识别到 Car_Issue.Owner_ID 关联的住户表");

                var hints = task.fieldHints ?? new ParkingOwnerFieldHints();
                var columns = new Dictionary<string, ParkingColumn>(StringComparer.OrdinalIgnoreCase)
                {
                    { "name", ResolveOwnerColumn(source.Columns, "name", hints.name) },
                    { "phone", ResolveOwnerColumn(source.Columns, "phone", hints.phone) },
                    { "room", ResolveOwnerColumn(source.Columns, "room", hints.room) },
                    // P_note 属于 Car_Issue，不是 P_Owner；住户基本资料和车辆备注是两张表。
                    { "note", null }
                };
                var issueColumns = LoadColumns(connection, "dbo", "Car_Issue");
                var issueNote = ResolveOwnerColumn(issueColumns, "note", hints.note);
                if (issueNote == null)
                    throw new InvalidOperationException(task.database + " 的 Car_Issue 表未识别到 P_note 备注列，已停止更新，防止丢失 PMS 操作来源");
                var plate = Clean(task.plate);
                if (String.IsNullOrWhiteSpace(plate))
                    throw new InvalidOperationException("住户资料更新缺少车牌，无法定位 Car_Issue.P_note");

                using (var transaction = connection.BeginTransaction(IsolationLevel.Serializable))
                {
                    var current = ReadOwner(connection, transaction, source, columns, task.externalOwnerId, true);
                    current.note = ReadIssueNote(connection, transaction, task.externalOwnerId, plate, issueNote, true);
                    var requested = task.values ?? new ParkingOwnerValues();
                    var desired = new ParkingOwnerValues
                    {
                        // 枫桦旧停车库的 P_Owner 没有姓名列；owner_Name 实际保存房号。
                        // 没有真实姓名列时忽略网页随 PMS 用户一并带来的姓名，绝不能写进房号。
                        name = columns["name"] == null ? null : Clean(requested.name),
                        phone = Clean(requested.phone),
                        room = Clean(requested.room),
                        note = AppendPmsSource(CleanMultiline(requested.note))
                    };
                    // 数据库已成功提交但首次回报遇到断网时，同一任务会再次领取。
                    // 读到目标值即按幂等成功返回，不能把已经完成的写入误报成并发冲突。
                    if (OwnerMatchesWithIssueNote(desired, current, columns, issueNote))
                    {
                        transaction.Commit();
                        return current;
                    }
                    AssertExpectedOwner(task.expected ?? new ParkingOwnerValues(), current, columns);
                    if (!String.Equals(CleanMultiline(GetOwnerValue((task.expected ?? new ParkingOwnerValues()), "note")), CleanMultiline(current.note), StringComparison.Ordinal))
                        throw new ParkingOwnerConflictException("旧系统的备注已被其他操作修改，请重新查询后再保存");

                    var assignments = new List<string>();
                    using (var update = connection.CreateCommand())
                    {
                        update.Transaction = transaction;
                        AddOwnerAssignment(update, assignments, columns["name"], "name", current.name, desired.name);
                        AddOwnerAssignment(update, assignments, columns["phone"], "phone", current.phone, desired.phone);
                        AddOwnerAssignment(update, assignments, columns["room"], "room", current.room, desired.room);
                        if (assignments.Count == 0)
                        {
                            if (String.Equals(CleanMultiline(current.note), CleanMultiline(desired.note), StringComparison.Ordinal))
                                throw new InvalidOperationException("住户资料没有发生变化");
                        }
                        if (assignments.Count > 0)
                        {
                            update.CommandText = "UPDATE " + QuoteName(source.Schema, source.Table) + " SET " +
                                String.Join(", ", assignments.ToArray()) + " WHERE CONVERT(NVARCHAR(200), " +
                                QuoteColumn(source.KeyColumn) + ") = @ownerId;";
                            update.Parameters.Add("@ownerId", SqlDbType.NVarChar, 200).Value = task.externalOwnerId.Trim();
                            update.CommandTimeout = 15;
                            var affected = update.ExecuteNonQuery();
                            if (affected != 1) throw new InvalidOperationException("住户更新影响了 " + affected + " 条记录，已回滚");
                        }
                        if (!String.Equals(CleanMultiline(current.note), CleanMultiline(desired.note), StringComparison.Ordinal))
                            UpdateIssueNote(connection, transaction, task.externalOwnerId, plate, issueNote, current.note, desired.note);
                    }

                    var result = ReadOwner(connection, transaction, source, columns, task.externalOwnerId, false);
                    result.note = ReadIssueNote(connection, transaction, task.externalOwnerId, plate, issueNote, false);
                    AssertOwnerWrittenWithIssueNote(desired, result, columns, issueNote);
                    transaction.Commit();
                    return result;
                }
            }
        }

        /** 执行网页提交的停车业务。续期及车辆结构性变化均调用旧系统存储过程。 */
        public static Dictionary<string, object> ExecuteOperation(AgentConfig config, string password, ParkingOperationTask task)
        {
            if (task == null || String.IsNullOrWhiteSpace(task.kind)) throw new InvalidOperationException("停车操作任务为空");
            Validate(config, password, task.database);
            var payload = task.payload ?? new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
            var plate = Value(payload, "plate");
            var newPlate = Value(payload, "newPlate");
            var admin = Value(payload, "admin") ?? "PMS";
            if (task.kind == "sync_vehicle_info")
                return SyncVehicleInfo(config, password, task, payload, plate);
            using (var connection = new SqlConnection(ConnectionString(config, password, task.database)))
            {
                connection.Open();
                if (task.kind == "add_vehicle")
                {
                    var effective = Value(payload, "effective") ?? ZeroBits();
                    var download = ZeroBits();
                    var registrationStart = payload.ContainsKey("startDate") ? RequiredDay(payload, "startDate") : DateTime.Today;
                    var registrationEnd = RequiredDay(payload, "endDate");
                    using (var transaction = connection.BeginTransaction(IsolationLevel.Serializable))
                    {
                        if (TryReadBindingVehicle(connection, transaction, plate) != null)
                            throw new InvalidOperationException("车牌已存在，请核对原登记记录");
                        PrepareRegistration(connection, transaction, task.database, plate, effective, payload, registrationStart, registrationEnd);
                        using (var command = Procedure(connection, transaction, "AddIssue"))
                        {
                            Add(command, "@owner_Name", SqlDbType.VarChar, 20, LegacyOwnerRoom(payload));
                            Add(command, "@owner_Add", SqlDbType.VarChar, 80, Value(payload, "ownerAddress") ?? "");
                            Add(command, "@owner_Tel", SqlDbType.VarChar, 80, Value(payload, "ownerPhone") ?? "");
                            Add(command, "@owner_Sex", SqlDbType.Int, 0, Number(payload, "ownerSex", 0));
                            Add(command, "@owner_depa", SqlDbType.VarChar, 50, Value(payload, "ownerDepartment") ?? "PMS");
                            Add(command, "@Owner_Image", SqlDbType.VarChar, 80, Value(payload, "ownerImage") ?? "");
                            Add(command, "@P_plate", SqlDbType.VarChar, 50, plate);
                            Add(command, "@P_Color", SqlDbType.VarChar, 10, Value(payload, "color") ?? "蓝");
                            Add(command, "@Car_Lei", SqlDbType.Int, 0, Number(payload, "carType", 1));
                            Add(command, "@Sart_Time", SqlDbType.DateTime, 0, registrationStart);
                            Add(command, "@End_Time", SqlDbType.DateTime, 0, registrationEnd);
                            Add(command, "@Car_ID", SqlDbType.VarChar, 20, Value(payload, "carId") ?? "0000000000");
                            Add(command, "@Car_Brand", SqlDbType.VarChar, 20, Value(payload, "identity") ?? "住户车");
                            Add(command, "@Car_Money", SqlDbType.Float, 0, NumberDecimal(payload, "amount", 0));
                            Add(command, "@Car_Deposit", SqlDbType.Float, 0, NumberDecimal(payload, "deposit", 0));
                            Add(command, "@Car_Zt", SqlDbType.Int, 0, Number(payload, "state", 1));
                            Add(command, "@P_note", SqlDbType.VarChar, 200, Value(payload, "note") ?? "操作来源：PMS系统");
                            Add(command, "@P_Admin", SqlDbType.VarChar, 20, admin);
                            Add(command, "@P_Spaces", SqlDbType.VarChar, 20, Value(payload, "spaces") ?? "");
                            Add(command, "@P_Effective", SqlDbType.VarChar, 256, effective);
                            Add(command, "@P_Download", SqlDbType.VarChar, 256, download);
                            command.ExecuteNonQuery();
                        }
                        var added = VerifyVehicle(connection, plate, "新增车牌", transaction, registrationEnd);
                        if (Value(added, "endDate") != Value(payload, "endDate") ||
                            Value(added, "effective") != effective || Value(added, "startDate") != SqlDay(registrationStart))
                            throw new InvalidOperationException("新增有效期回读不一致，已撤销登记");
                        transaction.Commit();
                        return effective.IndexOf('1') >= 0 ? FinishStandaloneDispatch(connection, task, added, plate, admin) : added;
                    }
                }
                if (task.kind == "renew_vehicle")
                {
                    if (task.expected != null && task.expected.ContainsKey("validityReversal"))
                        return RestoreParkingValidity(connection, task, plate);
                    // Palte_extend 会把续期流水写入旧库 P_moneyKeep（“最近的充值延期车辆”）。
                    // 该表的操作员必须使用旧库中预先建立的 PMS 账号，不能接受网页随意传入的名称。
                    const string renewalOperator = "PMS";
                    var renewalType = Number(payload, "feeType", 5);
                    var end = RequiredDay(payload, "endDate");
                    DateTime? start = payload.ContainsKey("startDate") ? RequiredDay(payload, "startDate") : (DateTime?)null;
                    if (start > end) throw new InvalidOperationException("开始日期晚于结束日期");
                    var identity = Value(payload, "renewalIdentity");
                    using (var transaction = connection.BeginTransaction(IsolationLevel.Serializable))
                    {
                        var before = ReadBindingVehicle(connection, transaction, plate);
                        if (!String.IsNullOrEmpty(task.sourceRecordId)) AssertVehicleRecord(task, before);
                        var issueId = Convert.ToInt32(before["P_id"], CultureInfo.InvariantCulture);
                        var priorCharge = VerifyRenewalAudit(connection, plate, renewalOperator, renewalType, issueId, transaction);
                        var journal = VehicleSnapshotPath(config, connection, task);
                        var receipt = LoadVehicleSnapshot(journal);
                        if (receipt != null)
                        {
                            if (priorCharge != null && Value(priorCharge, "id") == Value(receipt, "legacyAuditId") &&
                                Object.Equals(before["End_Time"], end) && SqlDay(end) == Value(receipt, "endDate") && SqlDay(before["Sart_Time"]) == Value(receipt, "startDate") &&
                                Convert.ToString(RawVehicleIdentity(before)) == Value(receipt, "identity"))
                            {
                                transaction.Rollback();
                                return FinishStandaloneDispatch(connection, task, receipt, plate, admin);
                            }
                            throw new InvalidOperationException("原续期流水已有执行凭据，现场数据已变化，请核对原流水");
                        }
                        var resumePreviousEnd = Value(payload, "resumePreviousEnd");
                        if (!String.IsNullOrEmpty(resumePreviousEnd) && SqlDay(before["End_Time"]) != resumePreviousEnd)
                            throw new InvalidOperationException("原单核对后到期日期发生变化，未重做续期，请刷新回执");
                        if (identity != null && identity != Value(before, before.ContainsKey("Car_Beand") ? "Car_Beand" : "Car_Brand"))
                        {
                            if (identity != "住户车" && identity != "租户车" && identity != "亲情车")
                                throw new InvalidOperationException("未知车辆类别");
                            var owner = ReadBindingOwner(connection, transaction, Value(before, "Owner_ID"));
                            using (var change = Procedure(connection, transaction, "Up_PakIssue"))
                            {
                                AddPreservedVehicleParameters(change, before, owner["owner_Name"], plate);
                                change.Parameters["@Car_Brand"].Value = identity;
                                change.ExecuteNonQuery();
                            }
                            AssertVehiclePreserved(before, ReadBindingVehicle(connection, transaction, plate), true);
                        }
                        // The vendor procedure rewrites every queue row, including old removals.
                        var protectWithdrawals = renewalType == 5 && !String.IsNullOrEmpty(task.sourceRecordId) &&
                            (task.database == "parking2" || (Convert.ToString(RawVehicleIdentity(before)).Trim() == "亲情车" &&
                            (identity == null || identity == "亲情车") && NumberDecimal(payload, "amount", 0) == 0));
                        if (renewalType == 5)
                        {
                            if ((start ?? Convert.ToDateTime(before["Sart_Time"])) > end)
                                throw new InvalidOperationException("续期截止日早于开始日期");
                            if (!protectWithdrawals) RetireStaleChannels(connection, transaction, plate, DispatchBits(connection, transaction, task.database, plate, before));
                        }
                        using (var command = Procedure(connection, transaction, "Palte_extend"))
                        {
                            if (protectWithdrawals)
                            {
                                var bits = Value(before, "P_Effective");
                                if (bits == null || bits.Length != 256 || bits.Any(x => x != '0' && x != '1'))
                                    throw new InvalidOperationException("原授权不完整，未续期");
                                command.CommandType = CommandType.Text;
                                command.CommandText = FamilyRenewalSql;
                                Add(command, "@phase2", SqlDbType.Bit, 0, task.database=="parking2");
                                Add(command, "@dispatch", SqlDbType.VarChar, 256, DispatchBits(connection,transaction,task.database,plate,before));
                                Add(command, "@bits", SqlDbType.VarChar, 256, bits);
                                Add(command, "@issue", SqlDbType.Int, 0, issueId);
                            }
                            Add(command, "@P_plate", SqlDbType.VarChar, 50, plate);
                            Add(command, "@type", SqlDbType.Int, 0, renewalType);
                            Add(command, "@P_money", SqlDbType.Float, 0, NumberDecimal(payload, "amount", 0));
                            Add(command, "@End_Time", SqlDbType.DateTime, 0, end);
                            Add(command, "@P_Admin", SqlDbType.VarChar, 20, renewalOperator);
                            command.ExecuteNonQuery();
                        }
                        if (start.HasValue)
                        {
                            using (var update = connection.CreateCommand())
                            {
                                update.Transaction = transaction;
                                update.CommandText = "UPDATE dbo.Car_Issue SET Sart_Time=@start WHERE P_id=@id AND P_plate=@plate";
                                Add(update, "@start", SqlDbType.DateTime, 0, start.Value);
                                Add(update, "@id", SqlDbType.Int, 0, before["P_id"]);
                                Add(update, "@plate", SqlDbType.VarChar, 50, plate);
                                update.ExecuteNonQuery();
                            }
                        }
                        var result = VerifyVehicle(connection, plate, "续期车牌", transaction);
                        var audit = VerifyRenewalAudit(connection, plate, renewalOperator, renewalType, Convert.ToInt32(result["issueId"], CultureInfo.InvariantCulture), transaction);
                        if (audit == null || (priorCharge != null && Value(priorCharge, "id") == Value(audit, "id")))
                            throw new InvalidOperationException("续期已更新车辆，但未在旧库最近的充值延期车辆中读到 PMS 操作记录");
                        result["legacyOperator"] = renewalOperator;
                        result["legacyAuditTable"] = "P_moneyKeep";
                        result["legacyAuditId"] = audit["id"];
                        result["legacyAuditType"] = renewalType;
                        result["legacyAuditVerified"] = true;
                        var final = ReadBindingVehicle(connection, transaction, plate);
                        result["previousIdentity"] = RawVehicleIdentity(before);
                        result["identity"] = RawVehicleIdentity(final);
                        result["previousStartDate"] = SqlDay(before["Sart_Time"]);
                        result["previousEndDate"] = SqlDay(before["End_Time"]);
                        if (!Object.Equals(final["End_Time"], end) ||
                            SqlDay(final["Sart_Time"]) != (start.HasValue ? Value(payload, "startDate") : SqlDay(before["Sart_Time"])) ||
                            (identity != null && Value(result, "identity") != identity))
                            throw new InvalidOperationException("续期后有效期或车辆类别回读不一致，已撤销");
                        if (renewalType == 5) PrepareCurrentChannels(connection, transaction, task.database, plate, final);
                        SaveVehicleSnapshot(journal, result);
                        transaction.Commit();
                        return FinishStandaloneDispatch(connection, task, result, plate, admin);
                    }
                }
                if (task.kind == "rebind_owner") return RebindParkingOwner(connection, task, payload);
                if (task.kind == "update_garages") return UpdateGarageAuthorizations(config, password, task, payload, plate, admin);
                if (task.kind == "update_vehicle_type") return UpdateVehicleType(config, connection, task, payload, plate, admin);
                if (task.kind == "change_plate")
                    return ChangePlatePreservingVehicle(config, connection, task, plate, newPlate);
                if (task.kind == "delete_vehicle")
                {
                    using (var transaction = connection.BeginTransaction())
                    {
                        var row = TryReadBindingVehicle(connection, transaction, plate);
                        var journal = VehicleSnapshotPath(config, connection, task);
                        var before = LoadVehicleSnapshot(journal);
                        if (row != null)
                        {
                            if (!String.IsNullOrEmpty(task.sourceRecordId)) AssertVehicleRecord(task, row);
                            var bits = Value(row, "P_Effective") ?? "";
                            var garageKeys = task.database == "parking1" ? new[] { "phase1" } : new[] { "phase2", "main" };
                            var authorized = garageKeys.Where(key => GarageChannels(key).Any(n => n <= bits.Length && bits[n - 1] == '1')).ToArray();
                            var observed = new Dictionary<string, object> {
                                { "issueId", Value(row, "P_id") }, { "garageList", String.Join(",", authorized) }, { "spaceNo", Value(row, "P_Spaces") },
                                { "startDate", SqlDay(row["Sart_Time"]) }, { "endDate", SqlDay(row["End_Time"]) }
                            };
                            if (before == null) SaveVehicleSnapshot(journal, observed);
                            else if (observed.Any(pair => Value(before, pair.Key) != Value(observed, pair.Key)))
                                throw new InvalidOperationException("待注销记录已变更，请重新核对");
                            before = observed;
                        }
                        if (row != null) DeleteGaragePlate(connection, transaction, plate, admin,
                            Number(payload, "refund", 0), Number(payload, "depositRefund", 0));
                        using (var check = connection.CreateCommand())
                        {
                            check.Transaction = transaction;
                            check.CommandText = "SELECT COUNT(*) FROM Car_Issue WHERE P_plate=@plate";
                            Add(check, "@plate", SqlDbType.VarChar, 50, plate);
                            var count = Convert.ToInt32(check.ExecuteScalar());
                            if (count != 0) throw new InvalidOperationException("注销存储过程执行后旧库仍存在该车牌");
                            transaction.Commit();
                            WaitForWithdrawal(connection, plate);
                            if (before != null)
                                before["garages"] = (Value(before, "garageList") ?? "").Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
                            return new Dictionary<string, object> { { "verified", true }, { "remaining", count }, { "beforeDeletion", before } };
                        }
                    }
                }
                if (task.kind == "download_vehicle")
                {
                    var sent = new HashSet<int>();
                    var issue = ExecuteDownloadVehicle(connection, payload, plate, admin, task.sourceRecordId, null, sent, task.database);
                    return WaitForDownloadConfirmation(connection, plate, task.database, 60000, payload, admin, issue, sent);
                }
                throw new InvalidOperationException("不支持的停车操作：" + task.kind);
            }
        }

        private sealed class ParkingVehicleSyncSnapshot
        {
            public string IssueId { get; set; }
            public string Plate { get; set; }
            public string OwnerId { get; set; }
            public string Room { get; set; }
            public DateTime? EndDate { get; set; }
            public string Note { get; set; }
        }

        /**
         * 一期、二期同车牌资料对齐：源库只读锁定，目标库串行化写入。
         * 只复用房号和备注；到期日属于各库续期业务，不在资料复用中修改。
         * 每个 UPDATE 都带原值条件并在同一事务内回读，不允许宽泛按车牌改多条数据。
         */
        private static Dictionary<string, object> SyncVehicleInfo(AgentConfig config, string password,
            ParkingOperationTask task, Dictionary<string, object> payload, string plate)
        {
            var sourceDatabase = Clean(Value(payload, "sourceDatabase"));
            var sourceRecordId = Clean(Value(payload, "sourceRecordId"));
            var targetRecordId = Clean(task.sourceRecordId);
            var sourcePlate = Clean(Value(payload, "sourcePlate")) ?? Clean(plate);
            var targetPlate = Clean(Value(payload, "targetPlate")) ?? Clean(plate);
            if (sourceDatabase == null || sourceRecordId == null || targetRecordId == null || sourcePlate == null || targetPlate == null)
                throw new InvalidOperationException("车辆资料同步缺少源库、源记录、目标记录或车牌");
            if (!String.Equals(NormalizePlate(sourcePlate), NormalizePlate(targetPlate), StringComparison.Ordinal))
                throw new InvalidOperationException("只能同步一期、二期中的同一车牌");
            EnsureConfiguredParkingDatabase(config, sourceDatabase);
            EnsureConfiguredParkingDatabase(config, task.database);
            if (String.Equals(sourceDatabase, task.database, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("源停车库和目标停车库不能相同");

            using (var sourceConnection = new SqlConnection(ConnectionString(config, password, sourceDatabase)))
            using (var targetConnection = new SqlConnection(ConnectionString(config, password, task.database)))
            {
                sourceConnection.Open();
                targetConnection.Open();
                var sourceOwner = FindOwnerSource(sourceConnection);
                var targetOwner = FindOwnerSource(targetConnection);
                if (sourceOwner == null || targetOwner == null)
                    throw new InvalidOperationException("一期或二期停车库未识别到 P_Owner 住户表");
                var sourceRoomColumn = ResolveOwnerColumn(sourceOwner.Columns, "room", null);
                var targetRoomColumn = ResolveOwnerColumn(targetOwner.Columns, "room", null);
                var sourceNoteColumn = ResolveOwnerColumn(LoadColumns(sourceConnection, "dbo", "Car_Issue"), "note", "P_note");
                var targetNoteColumn = ResolveOwnerColumn(LoadColumns(targetConnection, "dbo", "Car_Issue"), "note", "P_note");
                if (sourceRoomColumn == null || targetRoomColumn == null || sourceNoteColumn == null || targetNoteColumn == null)
                    throw new InvalidOperationException("一期或二期停车库缺少 owner_Name/P_note 必要字段，已停止同步");

                using (var sourceTransaction = sourceConnection.BeginTransaction(IsolationLevel.Serializable))
                using (var targetTransaction = targetConnection.BeginTransaction(IsolationLevel.Serializable))
                {
                    var source = ReadVehicleSyncSnapshot(sourceConnection, sourceTransaction, sourceOwner,
                        ref sourceRoomColumn, sourceNoteColumn, sourceRecordId, sourcePlate, true);
                    var target = ReadVehicleSyncSnapshot(targetConnection, targetTransaction, targetOwner,
                        ref targetRoomColumn, targetNoteColumn, targetRecordId, targetPlate, true);
                    if (source.Room == null)
                        throw new InvalidOperationException("源停车库房号为空，不会清空目标库房号");
                    var desiredRoom = ResolveAvailableOwnerRoom(targetConnection, targetTransaction, targetOwner,
                        targetRoomColumn, target.OwnerId, source.Room);
                    if (VehicleSyncMatches(target, source, desiredRoom))
                    {
                        var already = VehicleSyncResult(sourceDatabase, task.database, target, target,
                            !String.Equals(source.Room, desiredRoom, StringComparison.Ordinal), true);
                        targetTransaction.Commit();
                        sourceTransaction.Commit();
                        return already;
                    }
                    AssertExpectedVehicleSync(task.expected, target);

                    if (!String.Equals(Clean(target.Room), Clean(desiredRoom), StringComparison.Ordinal))
                        UpdateOwnerRoomForSync(targetConnection, targetTransaction, targetOwner, targetRoomColumn,
                            target.OwnerId, target.Room, desiredRoom);
                    if (!String.Equals(CleanMultiline(target.Note), CleanMultiline(source.Note), StringComparison.Ordinal))
                        UpdateIssueNoteForSync(targetConnection, targetTransaction, targetNoteColumn,
                            target.IssueId, targetPlate, target.Note, source.Note);

                    var written = ReadVehicleSyncSnapshot(targetConnection, targetTransaction, targetOwner,
                        ref targetRoomColumn, targetNoteColumn, targetRecordId, targetPlate, false);
                    AssertVehicleSyncWritten(source, desiredRoom, written);
                    var result = VehicleSyncResult(sourceDatabase, task.database, target, written,
                        !String.Equals(source.Room, desiredRoom, StringComparison.Ordinal), false);
                    targetTransaction.Commit();
                    sourceTransaction.Commit();
                    return result;
                }
            }
        }

        private static ParkingVehicleSyncSnapshot ReadVehicleSyncSnapshot(SqlConnection connection,
            SqlTransaction transaction, ParkingOwnerSource ownerSource, ref ParkingColumn roomColumn,
            ParkingColumn noteColumn, string issueId, string plate, bool lockRow)
        {
            string ownerId;
            DateTime? endDate;
            string note;
            string actualIssueId;
            string actualPlate;
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = "SELECT TOP 2 [P_id], [P_plate], [Owner_ID], [End_Time], " +
                    QuoteColumn(noteColumn.Name) + " FROM [dbo].[Car_Issue]" +
                    (lockRow ? " WITH (UPDLOCK, HOLDLOCK)" : "") +
                    " WHERE CONVERT(NVARCHAR(100), [P_id])=@issueId AND CONVERT(NVARCHAR(100), [P_plate])=@plate;";
                command.Parameters.Add("@issueId", SqlDbType.NVarChar, 100).Value = issueId;
                command.Parameters.Add("@plate", SqlDbType.NVarChar, 100).Value = plate;
                command.CommandTimeout = 15;
                using (var reader = command.ExecuteReader())
                {
                    if (!reader.Read()) throw new InvalidOperationException("停车库中找不到指定记录 #" + issueId + " 车牌 " + plate);
                    ownerId = reader["Owner_ID"] == DBNull.Value ? null : Convert.ToString(reader["Owner_ID"], CultureInfo.InvariantCulture);
                    endDate = reader["End_Time"] == DBNull.Value ? (DateTime?)null : Convert.ToDateTime(reader["End_Time"], CultureInfo.InvariantCulture);
                    note = reader[noteColumn.Name] == DBNull.Value ? null : Convert.ToString(reader[noteColumn.Name]);
                    actualIssueId = Convert.ToString(reader["P_id"], CultureInfo.InvariantCulture);
                    actualPlate = Convert.ToString(reader["P_plate"]);
                    if (reader.Read()) throw new InvalidOperationException("指定停车记录 #" + issueId + " 对应多条数据，已停止同步");
                }
            }
            if (String.IsNullOrWhiteSpace(ownerId)) throw new InvalidOperationException("停车记录 #" + issueId + " 没有绑定住户");
            var columns = new Dictionary<string, ParkingColumn>(StringComparer.OrdinalIgnoreCase)
            {
                { "name", null }, { "phone", null }, { "room", roomColumn }, { "note", null }
            };
            var owner = ReadOwner(connection, transaction, ownerSource, columns, ownerId, lockRow);
            roomColumn = columns["room"];
            return new ParkingVehicleSyncSnapshot
            {
                IssueId = actualIssueId,
                Plate = actualPlate,
                OwnerId = ownerId,
                Room = owner.room,
                EndDate = endDate,
                Note = note
            };
        }

        private static void AssertExpectedVehicleSync(Dictionary<string, object> expected, ParkingVehicleSyncSnapshot target)
        {
            expected = expected ?? new Dictionary<string, object>();
            var expectedRoom = Clean(Value(expected, "room"));
            var expectedNote = CleanMultiline(Value(expected, "note"));
            if (!String.Equals(expectedRoom, Clean(target.Room), StringComparison.Ordinal))
                throw new InvalidOperationException("目标库房号已被其他操作修改，请重新查询后再同步");
            if (!String.Equals(expectedNote, CleanMultiline(target.Note), StringComparison.Ordinal))
                throw new InvalidOperationException("目标库备注已被其他操作修改，请重新查询后再同步");
        }

        private static string ResolveAvailableOwnerRoom(SqlConnection connection, SqlTransaction transaction,
            ParkingOwnerSource source, ParkingColumn roomColumn, string ownerId, string requestedRoom)
        {
            requestedRoom = Clean(requestedRoom);
            if (requestedRoom == null) throw new InvalidOperationException("源停车库房号为空");
            for (var suffix = 1; suffix <= 999; suffix++)
            {
                var candidate = suffix == 1 ? requestedRoom : requestedRoom + "/" + suffix.ToString(CultureInfo.InvariantCulture);
                if (roomColumn.CharacterLimit > 0 && candidate.Length > roomColumn.CharacterLimit)
                    throw new InvalidOperationException("房号“" + requestedRoom + "”遇到重名，但加自增后缀后超过旧库 " + roomColumn.CharacterLimit + " 字限制");
                using (var command = connection.CreateCommand())
                {
                    command.Transaction = transaction;
                    command.CommandText = "SELECT COUNT_BIG(1) FROM " + QuoteName(source.Schema, source.Table) +
                        " WITH (UPDLOCK, HOLDLOCK) WHERE CONVERT(NVARCHAR(4000), " + QuoteColumn(roomColumn.Name) +
                        ")=@room AND CONVERT(NVARCHAR(200), " + QuoteColumn(source.KeyColumn) + ")<>@ownerId;";
                    command.Parameters.Add("@room", SqlDbType.NVarChar, Math.Max(1, roomColumn.CharacterLimit > 0 ? roomColumn.CharacterLimit : 4000)).Value = candidate;
                    command.Parameters.Add("@ownerId", SqlDbType.NVarChar, 200).Value = ownerId;
                    command.CommandTimeout = 15;
                    if (Convert.ToInt64(command.ExecuteScalar(), CultureInfo.InvariantCulture) == 0) return candidate;
                }
            }
            throw new InvalidOperationException("房号“" + requestedRoom + "”重名过多，已停止同步");
        }

        internal static string ResolveAvailableOwnerRoomForTest(string requestedRoom, int characterLimit, params string[] occupied)
        {
            requestedRoom = Clean(requestedRoom);
            var used = new HashSet<string>(occupied ?? new string[0], StringComparer.Ordinal);
            for (var suffix = 1; suffix <= 999; suffix++)
            {
                var candidate = suffix == 1 ? requestedRoom : requestedRoom + "/" + suffix.ToString(CultureInfo.InvariantCulture);
                if (characterLimit > 0 && candidate.Length > characterLimit) throw new InvalidOperationException("房号加后缀后超长");
                if (!used.Contains(candidate)) return candidate;
            }
            throw new InvalidOperationException("房号重名过多");
        }

        private static void UpdateOwnerRoomForSync(SqlConnection connection, SqlTransaction transaction,
            ParkingOwnerSource source, ParkingColumn roomColumn, string ownerId, string before, string after)
        {
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = "UPDATE " + QuoteName(source.Schema, source.Table) + " SET " +
                    QuoteColumn(roomColumn.Name) + "=@after WHERE CONVERT(NVARCHAR(200), " + QuoteColumn(source.KeyColumn) +
                    ")=@ownerId AND ISNULL(CONVERT(NVARCHAR(4000), " + QuoteColumn(roomColumn.Name) + "), N'')=@before;";
                command.Parameters.Add("@after", SqlDbType.NVarChar, Math.Max(1, roomColumn.CharacterLimit > 0 ? roomColumn.CharacterLimit : 4000)).Value = after;
                command.Parameters.Add("@ownerId", SqlDbType.NVarChar, 200).Value = ownerId;
                command.Parameters.Add("@before", SqlDbType.NVarChar, 4000).Value = before ?? "";
                command.CommandTimeout = 15;
                if (command.ExecuteNonQuery() != 1) throw new InvalidOperationException("目标库房号已被其他操作修改，本次同步已回滚");
            }
        }

        private static void UpdateIssueNoteForSync(SqlConnection connection, SqlTransaction transaction,
            ParkingColumn noteColumn, string issueId, string plate, string before, string after)
        {
            if (after != null && noteColumn.CharacterLimit > 0 && after.Length > noteColumn.CharacterLimit)
                throw new InvalidOperationException("源库备注超过目标库 " + noteColumn.CharacterLimit + " 字限制");
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = "UPDATE [dbo].[Car_Issue] SET " + QuoteColumn(noteColumn.Name) +
                    "=@after WHERE CONVERT(NVARCHAR(100), [P_id])=@issueId AND CONVERT(NVARCHAR(100), [P_plate])=@plate" +
                    " AND ISNULL(CONVERT(NVARCHAR(4000), " + QuoteColumn(noteColumn.Name) + "), N'')=@before;";
                command.Parameters.Add("@after", SqlDbType.NVarChar, Math.Max(1, noteColumn.CharacterLimit > 0 ? noteColumn.CharacterLimit : 4000)).Value =
                    after == null ? (object)DBNull.Value : after;
                command.Parameters.Add("@issueId", SqlDbType.NVarChar, 100).Value = issueId;
                command.Parameters.Add("@plate", SqlDbType.NVarChar, 100).Value = plate;
                command.Parameters.Add("@before", SqlDbType.NVarChar, 4000).Value = before ?? "";
                command.CommandTimeout = 15;
                if (command.ExecuteNonQuery() != 1) throw new InvalidOperationException("目标库备注已被其他操作修改，本次同步已回滚");
            }
        }

        private static void AssertUniqueVehiclePlate(SqlConnection connection, SqlTransaction transaction,
            string issueId, string plate)
        {
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = "SELECT COUNT_BIG(1) FROM [dbo].[Car_Issue] WITH (UPDLOCK, HOLDLOCK)" +
                    " WHERE CONVERT(NVARCHAR(100), [P_plate])=@plate;";
                command.Parameters.Add("@plate", SqlDbType.NVarChar, 100).Value = plate;
                command.CommandTimeout = 15;
                var count = Convert.ToInt64(command.ExecuteScalar(), CultureInfo.InvariantCulture);
                if (count != 1) throw new InvalidOperationException("目标库车牌 " + plate + " 存在 " + count + " 条记录，Palte_extend 无法精确定位单条，已停止同步");
            }
        }

        private static bool VehicleSyncMatches(ParkingVehicleSyncSnapshot target,
            ParkingVehicleSyncSnapshot source, string desiredRoom)
        {
            var sameRoom = String.Equals(Clean(target.Room), Clean(desiredRoom), StringComparison.Ordinal) ||
                String.Equals(NormalizeRoomIdentity(target.Room), NormalizeRoomIdentity(source.Room), StringComparison.Ordinal);
            return sameRoom && String.Equals(CleanMultiline(target.Note), CleanMultiline(source.Note), StringComparison.Ordinal);
        }

        private static void AssertVehicleSyncWritten(ParkingVehicleSyncSnapshot source, string desiredRoom,
            ParkingVehicleSyncSnapshot written)
        {
            if (!String.Equals(Clean(desiredRoom), Clean(written.Room), StringComparison.Ordinal))
                throw new InvalidOperationException("房号写入后读回不一致，本次同步已回滚");
            if (!String.Equals(CleanMultiline(source.Note), CleanMultiline(written.Note), StringComparison.Ordinal))
                throw new InvalidOperationException("备注写入后读回不一致，本次同步已回滚");
        }

        private static Dictionary<string, object> VehicleSyncResult(string sourceDatabase, string targetDatabase,
            ParkingVehicleSyncSnapshot before, ParkingVehicleSyncSnapshot after, bool roomConflictAdjusted, bool alreadySynced)
        {
            return new Dictionary<string, object>
            {
                { "verified", true }, { "alreadySynced", alreadySynced },
                { "sourceDatabase", sourceDatabase }, { "targetDatabase", targetDatabase },
                { "plate", after.Plate }, { "targetOwnerId", after.OwnerId },
                { "beforeRoom", before.Room }, { "afterRoom", after.Room },
                { "beforeNote", before.Note }, { "afterNote", after.Note },
                { "roomConflictAdjusted", roomConflictAdjusted }
            };
        }

        private static bool SameDate(DateTime? left, DateTime? right)
        {
            return left.HasValue == right.HasValue && (!left.HasValue || left.Value.Date == right.Value.Date);
        }

        private static string DateText(DateTime? value)
        {
            return value.HasValue ? value.Value.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) : null;
        }

        private static string NormalizeRoomIdentity(string value)
        {
            value = Clean(value);
            if (value == null) return null;
            var parts = value.Replace('\\', '/').Replace('-', '/').Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries)
                .Select(delegate(string item) { return item.Trim(); }).ToArray();
            if (parts.Length >= 4 && parts.All(delegate(string item) { int number; return Int32.TryParse(item, out number); }))
                return String.Join("/", parts.Take(3).ToArray());
            return String.Join("/", parts);
        }

        private static string NormalizePlate(string value)
        {
            return (value ?? "").Replace(" ", "").Replace("·", "").Trim().ToUpperInvariant();
        }

        private static void EnsureConfiguredParkingDatabase(AgentConfig config, string database)
        {
            if (!String.Equals(database, config.ParkingPhase1Database, StringComparison.OrdinalIgnoreCase) &&
                !String.Equals(database, config.ParkingPhase2Database, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("任务指定的停车数据库不在本机配置中：" + database);
        }

        private static bool IsLegacyRoom(string value)
        {
            var text = Regex.Replace((value ?? "").Trim(), @"\s+", "");
            text = Regex.Replace(text, @"^已隐藏|(?:换车牌|新车|租客|租)$|室$", "");
            text = Regex.Replace(text, @"[弄号幢栋\\-]", "/");
            return Regex.IsMatch(text, @"^(?:(?:198|228)/\d{1,2}/\d{2,4}(?:/\d+)?|\d{1,2}/\d{2,4}(?:/\d{1,2})?)$");
        }

        internal static string BindingRoom(Dictionary<string, object> owner)
        {
            var name = Value(owner, "owner_Name");
            if (IsLegacyRoom(name)) return name;
            var address = Value(owner, "owner_Add");
            return IsLegacyRoom(address) ? address : null;
        }

        internal static string CanonicalBindingRoom(string room)
        {
            var match = Regex.Match((room ?? "").Trim(), @"^(198|228)[/-](\d{1,2})[/-](\d{2,4})(?:/\d+)?$");
            if (!match.Success || Int32.Parse(match.Groups[2].Value) <= 0 || Int32.Parse(match.Groups[3].Value) <= 0)
                throw new InvalidOperationException("绑定房号必须来自 PMS 房产，例如 198/8/102");
            return match.Groups[1].Value + "/" + Int32.Parse(match.Groups[2].Value) + "/" + Int32.Parse(match.Groups[3].Value);
        }

        internal static string NextBindingRoom(string room, IEnumerable<string> existing)
        {
            var canonical = CanonicalBindingRoom(room);
            var used = new HashSet<string>(existing.Select(delegate(string name) { return (name ?? "").Trim(); }), StringComparer.OrdinalIgnoreCase);
            if (!used.Contains(canonical)) return canonical;
            var highest = 1;
            foreach (var name in used)
            {
                if (!name.StartsWith(canonical + "/", StringComparison.OrdinalIgnoreCase)) continue;
                int suffix;
                if (Int32.TryParse(name.Substring(canonical.Length + 1), out suffix)) highest = Math.Max(highest, suffix);
            }
            if (highest == Int32.MaxValue) throw new InvalidOperationException("房号编号超出范围，已停止写入");
            var result = canonical + "/" + (highest + 1).ToString(CultureInfo.InvariantCulture);
            if (result.Length > 20) throw new InvalidOperationException("旧停车系统房号超过 20 字符，已停止写入");
            return result;
        }

        // 仅住户建档插入 P_Owner；车辆关联仍由原 Up_PakIssue 维护。整个动作失败即回滚。
        private static Dictionary<string, object> RebindParkingOwner(SqlConnection connection, ParkingOperationTask task, Dictionary<string, object> payload)
        {
            if (Number(payload, "bindingContract", 0) != 1) throw new InvalidOperationException("旧版变更绑定任务缺少 PMS 房号，请重新选择房号提交");
            var plate = Value(payload, "plate");
            var room = CanonicalBindingRoom(Value(payload, "ownerRoom"));
            var phone = Value(payload, "ownerPhone") ?? "";
            if (phone.Length > 80) throw new InvalidOperationException("业主电话超过旧停车系统 80 字符上限");
            using (var transaction = connection.BeginTransaction(IsolationLevel.Serializable))
            {
                // 旧软件也可能并发建档；表锁保护编号分配+插入，不能先查后在另一个事务中插入。
                var existing = LockedBindingNames(connection, transaction, room);
                var before = ReadBindingVehicle(connection, transaction, plate);
                if (!String.IsNullOrEmpty(task.sourceRecordId) && task.sourceRecordId != Value(before, "P_id"))
                    throw new InvalidOperationException("车牌的车辆记录已变化，请重新查询再绑定");
                var oldId = Value(before, "Owner_ID");
                var oldOwner = ReadBindingOwner(connection, transaction, oldId);
                var expectedId = Value(payload, "previousOwnerId");
                var restoreId = Value(payload, "restoreOwnerId");
                var marker = "PMS绑定:" + task.taskId.ToString(CultureInfo.InvariantCulture);
                // 只有本任务的专属建档标记才允许作为丢失回执后的幂等重放依据。
                if ((Value(oldOwner, "owner_depa") == marker || (!String.IsNullOrEmpty(restoreId) && oldId == restoreId)) && CanonicalBindingRoom(BindingRoom(oldOwner)) == room &&
                    (Value(oldOwner, "owner_Tel") ?? "") == phone)
                {
                    var original = ReadBindingOwner(connection, transaction, expectedId);
                    transaction.Commit();
                    return BindingResult(before, original, oldOwner, expectedId, oldId);
                }
                if (String.IsNullOrEmpty(expectedId) || oldId != expectedId)
                    throw new InvalidOperationException("车辆绑定住户已改变，请重新查询后提交；没有修改旧库");
                var targetId = restoreId;
                Dictionary<string, object> target;
                if (!String.IsNullOrEmpty(restoreId))
                {
                    target = ReadBindingOwner(connection, transaction, restoreId);
                    if (CanonicalBindingRoom(BindingRoom(target)) != room || (Value(target, "owner_Tel") ?? "") != phone)
                        throw new InvalidOperationException("原住户资料已变化，不能自动恢复，请重新选择房号");
                }
                else
                {
                    var targetRoom = NextBindingRoom(room, existing);
                    targetId = InsertBindingOwner(connection, transaction, targetRoom, room, phone, marker);
                    target = ReadBindingOwner(connection, transaction, targetId);
                    if (Value(target, "owner_Name") != targetRoom || (Value(target, "owner_Tel") ?? "") != phone)
                        throw new InvalidOperationException("旧库住户建档读回不一致，已撤销本次操作");
                }
                using (var command = Procedure(connection, "Up_PakIssue"))
                {
                    command.Transaction = transaction;
                    AddBindingProcedureParameters(command, before, Value(target, "owner_Name"));
                    command.ExecuteNonQuery();
                }
                var after = ReadBindingVehicle(connection, transaction, plate);
                if (Value(after, "Owner_ID") != targetId) throw new InvalidOperationException("Up_PakIssue 未绑定到所选住户，已撤销本次操作");
                foreach (var key in new[] { "P_id", "P_plate", "End_Time", "Sart_Time", "Car_Money", "Car_Deposit", "Car_Zt", "Car_ID", "P_Color", "Car_Lei", "Car_Beand", "Car_Brand", "P_note", "P_Spaces", "P_Effective", "P_Download" })
                {
                    if (Value(before, key) != Value(after, key)) throw new InvalidOperationException("绑定过程意外改变车辆字段 " + key + "，已撤销本次操作");
                }
                transaction.Commit();
                return BindingResult(after, oldOwner, target, oldId, targetId);
            }
        }

        private static List<string> LockedBindingNames(SqlConnection connection, SqlTransaction transaction, string room)
        {
            var existing = new List<string>();
            using (var names = connection.CreateCommand())
            {
                names.Transaction = transaction;
                names.CommandText = "SELECT owner_Name FROM dbo.P_Owner WITH (TABLOCKX,HOLDLOCK) WHERE owner_Name=@room OR owner_Name LIKE @prefix";
                Add(names, "@room", SqlDbType.VarChar, 20, room);
                Add(names, "@prefix", SqlDbType.VarChar, 24, room + "/%");
                using (var reader = names.ExecuteReader()) while (reader.Read()) existing.Add(Convert.ToString(reader[0]));
            }
            return existing;
        }

        private static string InsertBindingOwner(SqlConnection connection, SqlTransaction transaction, string targetRoom, string room, string phone, string marker)
        {
            using (var insert = connection.CreateCommand())
            {
                insert.Transaction = transaction;
                insert.CommandText = @"
DECLARE @created TABLE (id NVARCHAR(30));
IF COLUMNPROPERTY(OBJECT_ID(N'dbo.P_Owner'), 'UserID', 'IsIdentity') = 1
 INSERT INTO dbo.P_Owner(owner_Name,owner_Add,owner_Tel,owner_Sex,owner_depa,Owner_Image)
 OUTPUT INSERTED.UserID INTO @created VALUES(@room,@address,@phone,0,@marker,'');
ELSE
 INSERT INTO dbo.P_Owner(UserID,owner_Name,owner_Add,owner_Tel,owner_Sex,owner_depa,Owner_Image)
 OUTPUT INSERTED.UserID INTO @created SELECT ISNULL(MAX(CONVERT(BIGINT,UserID)),0)+1,@room,@address,@phone,0,@marker,'' FROM dbo.P_Owner;
SELECT id FROM @created;";
                Add(insert, "@room", SqlDbType.VarChar, 20, targetRoom);
                Add(insert, "@address", SqlDbType.VarChar, 80, room);
                Add(insert, "@phone", SqlDbType.VarChar, 80, phone);
                Add(insert, "@marker", SqlDbType.VarChar, 50, marker);
                return Convert.ToString(insert.ExecuteScalar(), CultureInfo.InvariantCulture);
            }
        }

        internal static void AddBindingProcedureParameters(SqlCommand command, Dictionary<string, object> current, string targetRoom)
        {
            Add(command, "@Pak_plate", SqlDbType.VarChar, 50, current["P_plate"]);
            Add(command, "@y_Pak_plate", SqlDbType.VarChar, 50, current["P_plate"]);
            Add(command, "@P_Color", SqlDbType.VarChar, 10, current["P_Color"]);
            Add(command, "@Car_Lei", SqlDbType.Int, 0, current["Car_Lei"]);
            Add(command, "@owner_Name", SqlDbType.VarChar, 20, targetRoom);
            Add(command, "@Car_Brand", SqlDbType.VarChar, 20, Value(current, "Car_Beand") ?? Value(current, "Car_Brand"));
            Add(command, "@P_note", SqlDbType.VarChar, 200, current["P_note"]);
            Add(command, "@admin", SqlDbType.VarChar, 20, "PMS");
            Add(command, "@P_Spaces", SqlDbType.VarChar, 20, current["P_Spaces"]);
            Add(command, "@P_Effective", SqlDbType.VarChar, 256, current["P_Effective"]);
            Add(command, "@P_Download", SqlDbType.VarChar, 256, current["P_Download"]);
        }

        // Never derive an existing vehicle's classification from a page label or another database.
        internal static object RawVehicleIdentity(Dictionary<string, object> row)
        {
            if (row.ContainsKey("Car_Beand") && row.ContainsKey("Car_Brand") &&
                !Object.Equals(row["Car_Beand"], row["Car_Brand"]))
                throw new InvalidOperationException("旧库车型双列不一致，已停止操作；不能自动互补或覆盖");
            if (row.ContainsKey("Car_Beand")) return row["Car_Beand"];
            if (row.ContainsKey("Car_Brand")) return row["Car_Brand"];
            throw new InvalidOperationException("旧库缺少车型原始字段，已停止操作");
        }

        internal static bool VehicleValueEquals(object first, object second)
        {
            var firstBytes = first as byte[]; var secondBytes = second as byte[];
            return firstBytes != null && secondBytes != null ? firstBytes.SequenceEqual(secondBytes) : Object.Equals(first, second);
        }

        internal static void AssertVehiclePreserved(Dictionary<string, object> before,
            Dictionary<string, object> after, bool changingIdentity, DateTime? familyExpiry = null)
        {
            foreach (var key in before.Keys)
            {
                if (String.Equals(key, "P_Admin", StringComparison.OrdinalIgnoreCase)) continue;
                if (!changingIdentity && String.Equals(key, "P_plate", StringComparison.OrdinalIgnoreCase)) continue;
                if (changingIdentity && (String.Equals(key, "Car_Beand", StringComparison.OrdinalIgnoreCase) ||
                    String.Equals(key, "Car_Brand", StringComparison.OrdinalIgnoreCase))) continue;
                if (familyExpiry.HasValue && String.Equals(key, "End_Time", StringComparison.OrdinalIgnoreCase))
                {
                    if (!after.ContainsKey(key) || !VehicleValueEquals(familyExpiry.Value, after[key]))
                        throw new InvalidOperationException("亲情车旧有效期写入后读回不一致，已撤销本次操作");
                    continue;
                }
                if (!after.ContainsKey(key) || !VehicleValueEquals(before[key], after[key]))
                    throw new InvalidOperationException("存储过程意外改变车辆字段 " + key + "，已撤销本次操作");
            }
        }

        internal static void AssertVehicleRecord(ParkingOperationTask task, Dictionary<string, object> row)
        {
            if (String.IsNullOrWhiteSpace(task.sourceRecordId) || task.sourceRecordId != Value(row, "P_id"))
                throw new InvalidOperationException("车辆记录已变化或缺少编号，请重新查询；没有修改旧库");
        }

        internal static void AddPreservedVehicleParameters(SqlCommand command, Dictionary<string, object> before,
            object ownerRoom, string newPlate)
        {
            Add(command, "@Pak_plate", SqlDbType.VarChar, 50, newPlate);
            Add(command, "@y_Pak_plate", SqlDbType.VarChar, 50, before["P_plate"]);
            Add(command, "@P_Color", SqlDbType.VarChar, 10, before["P_Color"]);
            Add(command, "@Car_Lei", SqlDbType.Int, 0, before["Car_Lei"]);
            Add(command, "@owner_Name", SqlDbType.VarChar, 20, ownerRoom);
            Add(command, "@Car_Brand", SqlDbType.VarChar, 20, RawVehicleIdentity(before));
            Add(command, "@P_note", SqlDbType.VarChar, 200, before["P_note"]);
            Add(command, "@admin", SqlDbType.VarChar, 20, "PMS");
            Add(command, "@P_Spaces", SqlDbType.VarChar, 20, before["P_Spaces"]);
            Add(command, "@P_Effective", SqlDbType.VarChar, 256, before["P_Effective"]);
            Add(command, "@P_Download", SqlDbType.VarChar, 256, before["P_Download"]);
        }

        internal static void SaveVehicleSnapshot(string path, Dictionary<string, object> row)
        {
            var table = new DataTable("Vehicle");
            foreach (var pair in row) table.Columns.Add(pair.Key, pair.Value == null ? typeof(string) : pair.Value.GetType());
            var record = table.NewRow();
            foreach (var pair in row) record[pair.Key] = pair.Value ?? DBNull.Value;
            table.Rows.Add(record);
            string xml;
            using (var writer = new System.IO.StringWriter(CultureInfo.InvariantCulture)) { table.WriteXml(writer, XmlWriteMode.WriteSchema); xml = writer.ToString(); }
            var encrypted = System.Security.Cryptography.ProtectedData.Protect(System.Text.Encoding.UTF8.GetBytes(xml), null,
                System.Security.Cryptography.DataProtectionScope.LocalMachine);
            using (var stream = new System.IO.FileStream(path, System.IO.FileMode.CreateNew, System.IO.FileAccess.Write, System.IO.FileShare.None))
            { stream.Write(encrypted, 0, encrypted.Length); stream.Flush(true); }
        }

        internal static Dictionary<string, object> LoadVehicleSnapshot(string path)
        {
            if (!System.IO.File.Exists(path)) return null;
            var decrypted = System.Security.Cryptography.ProtectedData.Unprotect(System.IO.File.ReadAllBytes(path), null,
                System.Security.Cryptography.DataProtectionScope.LocalMachine);
            var table = new DataTable();
            using (var reader = new System.IO.StringReader(System.Text.Encoding.UTF8.GetString(decrypted))) table.ReadXml(reader);
            if (table.Rows.Count != 1) throw new InvalidOperationException("原任务车辆快照损坏，禁止重办，请人工核对");
            var result = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
            foreach (DataColumn column in table.Columns) result[column.ColumnName] = table.Rows[0][column] == DBNull.Value ? null : table.Rows[0][column];
            return result;
        }

        private static string VehicleSnapshotPath(AgentConfig config, SqlConnection connection, ParkingOperationTask task)
        {
            var context = String.Join("\n", new[] { config.BaseUrl, config.AgentId, connection.DataSource, connection.Database,
                task.database, task.kind, task.taskId.ToString(CultureInfo.InvariantCulture), task.sourceRecordId,
                Value(task.payload, "plate"), Value(task.payload, "newPlate"), Value(task.payload, "identity") });
            string key;
            using (var hash = System.Security.Cryptography.SHA256.Create()) key = BitConverter.ToString(hash.ComputeHash(System.Text.Encoding.UTF8.GetBytes(context))).Replace("-", "");
            var root = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PmsDataSyncAssistant", "vehicle-preservation-v1");
            System.IO.Directory.CreateDirectory(root);
            return System.IO.Path.Combine(root, key + ".dat");
        }

        private static Dictionary<string, object> ChangePlatePreservingVehicle(AgentConfig config, SqlConnection connection,
            ParkingOperationTask task, string plate, string newPlate)
        {
            if (String.IsNullOrWhiteSpace(newPlate) || NormalizePlate(plate) == NormalizePlate(newPlate))
                throw new InvalidOperationException("新旧车牌不能为空或相同");
            using (var transaction = connection.BeginTransaction(IsolationLevel.Serializable))
            {
                var journal = VehicleSnapshotPath(config, connection, task);
                var snapshot = LoadVehicleSnapshot(journal);
                var before = TryReadBindingVehicle(connection, transaction, plate);
                if (before == null && snapshot != null)
                {
                    // Commit may have succeeded before a network/process failure. Only this exact task's
                    // durable pre-write snapshot permits recovery; new-plate existence alone proves nothing.
                    AssertVehicleRecord(task, snapshot);
                    var recovered = ReadBindingVehicle(connection, transaction, newPlate);
                    AssertVehiclePreserved(snapshot, recovered, false);
                    if (Value(snapshot, "P_plate") != plate || Value(recovered, "P_plate") != newPlate)
                        throw new InvalidOperationException("原任务换牌读回不一致，请人工核对");
                    transaction.Commit();
                    return new Dictionary<string, object> { { "verified", true }, { "preservationContract", 1 },
                        { "preserved", true }, { "database", task.database }, { "issueId", Value(recovered, "P_id") },
                        { "previousPlate", plate }, { "plate", newPlate }, { "before", snapshot }, { "after", recovered }, { "recovered", true } };
                }
                if (before == null) throw new InvalidOperationException("原牌不存在且没有本任务原值快照，禁止推断换牌成功");
                AssertVehicleRecord(task, before);
                if (snapshot != null) { AssertVehiclePreserved(snapshot, before, false); if (Value(snapshot, "P_plate") != plate) throw new InvalidOperationException("原任务车牌快照不匹配"); }
                if (TryReadBindingVehicle(connection, transaction, newPlate) != null)
                    throw new InvalidOperationException("新车牌已存在，未修改旧库");
                var owner = ReadBindingOwner(connection, transaction, Value(before, "Owner_ID"));
                using (var command = Procedure(connection, transaction, "Up_PakIssue"))
                {
                    AddPreservedVehicleParameters(command, before, owner["owner_Name"], newPlate);
                    if (snapshot == null) SaveVehicleSnapshot(journal, before);
                    command.ExecuteNonQuery();
                }
                var after = ReadBindingVehicle(connection, transaction, newPlate);
                AssertVehiclePreserved(before, after, false);
                if (!String.Equals(Value(after, "P_plate"), newPlate, StringComparison.Ordinal) ||
                    TryReadBindingVehicle(connection, transaction, plate) != null)
                    throw new InvalidOperationException("换牌后原牌或新牌读回不一致，已撤销本次操作");
                transaction.Commit();
                return new Dictionary<string, object> { { "verified", true }, { "preservationContract", 1 },
                    { "preserved", true }, { "database", task.database }, { "issueId", Value(after, "P_id") },
                    { "previousPlate", plate }, { "plate", newPlate }, { "before", before }, { "after", after } };
            }
        }

        internal static DateTime? FamilyTypeExpiry(Dictionary<string, object> original, string identity, Dictionary<string, object> expected)
        {
            if (identity == "亲情车" || Convert.ToString(RawVehicleIdentity(original), CultureInfo.InvariantCulture).Trim() != "亲情车" ||
                expected == null || !expected.ContainsKey("familyTypeExpiryDate")) return null;
            return RequiredDay(expected, "familyTypeExpiryDate");
        }

        private static Dictionary<string, object> VehicleTypeReceipt(ParkingOperationTask task, Dictionary<string, object> before,
            Dictionary<string, object> after, string identity, DateTime? familyExpiry)
        {
            var result = new Dictionary<string, object> {
                { "verified", true }, { "preservationContract", 1 }, { "preserved", true }, { "database", task.database },
                { "before", before }, { "after", after }, { "plate", Value(after, "P_plate") }, { "issueId", Value(after, "P_id") },
                { "previousIdentity", RawVehicleIdentity(before) }, { "identity", identity }
            };
            if (familyExpiry.HasValue)
            {
                var endDate = SqlDay(after["End_Time"]);
                var receiptAfter = new Dictionary<string, object>(after);
                receiptAfter["End_Time"] = endDate;
                result["after"] = receiptAfter;
                result["familyAuthorizationExpired"] = true;
                result["previousEndDate"] = SqlDay(before["End_Time"]);
                result["endDate"] = endDate;
            }
            return result;
        }

        private static Dictionary<string, object> UpdateVehicleType(AgentConfig config, SqlConnection connection, ParkingOperationTask task,
            Dictionary<string, object> payload, string plate, string admin)
        {
            var identity = Clean(Value(payload, "identity"));
            if (identity != "住户车" && identity != "租户车" && identity != "亲情车")
                throw new InvalidOperationException("车型只接受住户车、租户车或亲情车文字值");
            using (var transaction = connection.BeginTransaction(IsolationLevel.Serializable))
            {
                var before = ReadBindingVehicle(connection, transaction, plate);
                AssertVehicleRecord(task, before);
                var journal = VehicleSnapshotPath(config, connection, task);
                var snapshot = LoadVehicleSnapshot(journal);
                var expiry = FamilyTypeExpiry(snapshot ?? before, identity, task.expected);
                if (snapshot != null)
                {
                    AssertVehicleRecord(task, snapshot);
                    if (String.Equals(Convert.ToString(RawVehicleIdentity(before), CultureInfo.InvariantCulture), identity, StringComparison.Ordinal))
                    {
                        AssertVehiclePreserved(snapshot, before, true, expiry);
                        transaction.Commit();
                        var recovered = VehicleTypeReceipt(task, snapshot, before, identity, expiry);
                        recovered["recovered"] = true;
                        return recovered;
                    }
                    AssertVehiclePreserved(snapshot, before, true);
                    if (!Object.Equals(RawVehicleIdentity(snapshot), RawVehicleIdentity(before)))
                        throw new InvalidOperationException("原任务车型已发生其他变化，禁止重办，请重新查询");
                }
                var owner = ReadBindingOwner(connection, transaction, Value(before, "Owner_ID"));
                using (var command = Procedure(connection, transaction, "Up_PakIssue"))
                {
                    AddPreservedVehicleParameters(command, before, owner["owner_Name"], plate);
                    if (snapshot == null) SaveVehicleSnapshot(journal, before);
                    command.Parameters["@Car_Brand"].Value = identity;
                    command.Parameters["@admin"].Value = admin;
                    command.ExecuteNonQuery();
                }
                if (expiry.HasValue)
                {
                    using (var update = connection.CreateCommand())
                    {
                        update.Transaction = transaction;
                        update.CommandText = "UPDATE dbo.Car_Issue SET End_Time=@endDate WHERE P_id=@id AND P_plate=@plate";
                        Add(update, "@endDate", SqlDbType.DateTime, 0, expiry.Value);
                        Add(update, "@id", SqlDbType.Int, 0, before["P_id"]);
                        Add(update, "@plate", SqlDbType.VarChar, 50, plate);
                        update.ExecuteNonQuery();
                    }
                }
                var after = ReadBindingVehicle(connection, transaction, plate);
                AssertVehiclePreserved(before, after, true, expiry);
                var afterIdentity = Convert.ToString(RawVehicleIdentity(after), CultureInfo.InvariantCulture);
                if (!String.Equals(afterIdentity, identity, StringComparison.Ordinal))
                    throw new InvalidOperationException("车辆授权类型写入后读回不一致，已撤销本次操作");
                if (expiry.HasValue && Value(after, "P_Effective") != ZeroBits())
                {
                    RetireStaleChannels(connection, transaction, plate, DispatchBits(connection, transaction, task.database, plate, after));
                    PrepareCurrentChannels(connection, transaction, task.database, plate, after);
                }
                transaction.Commit();
                return VehicleTypeReceipt(task, before, after, afterIdentity, expiry);
            }
        }

        private static Dictionary<string, object> UpdateGarageAuthorizations(AgentConfig config, string password, ParkingOperationTask task,
            Dictionary<string, object> payload, string plate, string admin)
        {
            var requested = RequestedGarageKeys(payload);
            // 在任何库提交前先校验车位，避免先改一期、后发现二期参数缺失。
            var selectedMainSpace = SelectedMainSpace(payload, requested, "parking2");
            var results = new List<Dictionary<string, object>>();
            bool manual = Number(payload, "spaceSelection", 0) == 1 && Number(payload, "familyReviewId", 0) == 0;
            Dictionary<string, object> source = null;
            using (var sourceConnection = new SqlConnection(ConnectionString(config, password, task.database)))
            {
                sourceConnection.Open();
                var sourceNameColumn = manual ? ResolveOwnerColumn(LoadColumns(sourceConnection, "dbo", "P_Owner"), "name", null) : null;
                using (var sourceTransaction = sourceConnection.BeginTransaction(IsolationLevel.Serializable))
                {
                    source = TryReadBindingVehicle(sourceConnection, sourceTransaction, plate);
                    if (source != null && !String.IsNullOrEmpty(task.sourceRecordId)) AssertVehicleRecord(task, source);
                    if (manual)
                    {
                        if (source == null || !(source["Sart_Time"] is DateTime) || !(source["End_Time"] is DateTime))
                            throw new InvalidOperationException("源车辆或有效期缺失，请重新查询");
                        var owner = ReadBindingOwner(sourceConnection, sourceTransaction, Value(source, "Owner_ID"));
                        if (sourceNameColumn != null && Clean(Value(payload, "ownerName")) == null)
                            payload["ownerName"] = Value(owner, sourceNameColumn.Name);
                        if (Clean(Value(payload, "ownerAddress")) == null)
                            payload["ownerAddress"] = Clean(Value(owner, "owner_Add")) ?? LegacyOwnerRoom(payload);
                        if (Clean(Value(payload, "ownerPhone")) == null) payload["ownerPhone"] = Value(owner, "owner_Tel");
                    }
                    sourceTransaction.Commit();
                }
            }
            foreach (var database in new[] { "parking1", "parking2" }.OrderBy(db => RequestedGaragesForDatabase(requested, db).Any() ? 0 : 1))
            {
                Validate(config, password, database);
                using (var connection = new SqlConnection(ConnectionString(config, password, database)))
                {
                    connection.Open();
                    var ownerColumns = manual ? LoadColumns(connection, "dbo", "P_Owner") : null;
                    using (var transaction = connection.BeginTransaction(IsolationLevel.Serializable))
                    {
                        var before = TryReadBindingVehicle(connection, transaction, plate);
                        var wants = RequestedGaragesForDatabase(requested, database).ToArray();
                        if (wants.Length == 0 && (before == null ||
                            (Number(payload, "spaceSelection", 0) == 1 && Number(payload, "familyReviewId", 0) == 0)))
                        {
                            if (before != null)
                            {
                                DeleteGaragePlate(connection, transaction, plate, admin, 0, 0);
                                if (TryReadBindingVehicle(connection, transaction, plate) != null)
                                    throw new InvalidOperationException("取消授权后该库仍存在此车牌");
                            }
                            transaction.Commit();
                            results.Add(new Dictionary<string, object> {
                                { "database", database }, { "existed", before != null }, { "changed", before != null },
                                { "effective", ZeroBits() }, { "download", ZeroBits() }
                            });
                            continue;
                        }
                        if (before == null)
                        {
                            if (source == null) throw new InvalidOperationException("原库车辆档案不存在，无法复制授权，请重新查询");
                            InsertVehicleCopy(connection, transaction, source, payload, database, requested, admin);
                        }
                        else
                        {
                            var nextEffective = ApplyGarageSelection(Value(before, "P_Effective"), requested, database);
                            var nextDownload = ClearManagedDownload(Value(before, "P_Download"), database);
                            if (Value(before, "P_Effective") != nextEffective ||
                                (selectedMainSpace != null && database == "parking2" && Value(before, "P_Spaces") != selectedMainSpace) ||
                                (Number(payload, "familyReviewId", 0) > 0 && Number(before, "Car_Zt", -1) != 1))
                            using (var command = Procedure(connection, transaction, "Up_PakIssue"))
                            {
                                var owner = ReadBindingOwner(connection, transaction, Value(before, "Owner_ID"));
                                AddBindingProcedureParameters(command, before, Value(owner, "owner_Name"));
                                command.Parameters["@P_Effective"].Value = nextEffective;
                                command.Parameters["@P_Download"].Value = nextDownload;
                                if (database == "parking2" && selectedMainSpace != null) command.Parameters["@P_Spaces"].Value = selectedMainSpace;
                                command.Parameters["@admin"].Value = admin;
                                command.ExecuteNonQuery();
                            }
                        }
                        // Up_PakIssue only updates garage permissions. Activate the approved
                        // existing vehicle in the same transaction and verify both changes below.
                        if (before != null && Number(payload, "familyReviewId", 0) > 0 && Number(before, "Car_Zt", -1) != 1)
                        using (var activate = connection.CreateCommand())
                        {
                            activate.Transaction = transaction;
                            activate.CommandText = "UPDATE dbo.Car_Issue SET Car_Zt=1 WHERE P_id=@id AND P_plate=@plate";
                            Add(activate, "@id", SqlDbType.Int, 0, before["P_id"]);
                            Add(activate, "@plate", SqlDbType.VarChar, 50, plate);
                            activate.ExecuteNonQuery();
                        }
                        var after = ReadBindingVehicle(connection, transaction, plate);
                        bool profileChanged = false;
                        var expectedOwnerId = Value(after, "Owner_ID");
                        if (before != null && Value(before, "Owner_ID") != expectedOwnerId)
                            throw new InvalidOperationException("调整通道后绑定住户意外变化");
                        if (manual && wants.Length > 0)
                        {
                            profileChanged = SyncGarageProfile(connection, transaction, ownerColumns, source, after, payload, out expectedOwnerId);
                            after = ReadBindingVehicle(connection, transaction, plate);
                            if (!Object.Equals(after["Sart_Time"], source["Sart_Time"]) || !Object.Equals(after["End_Time"], source["End_Time"]))
                                throw new InvalidOperationException("车库有效期读回不一致");
                        }
                        AssertGarageSelection(after, requested, database);
                        if (expectedOwnerId != Value(after, "Owner_ID"))
                            throw new InvalidOperationException("授权后绑定住户发生变化，已撤销该库本次修改");
                        if (database == "parking2" && selectedMainSpace != null && (Value(after, "P_Spaces") ?? "").Trim() != selectedMainSpace)
                            throw new InvalidOperationException("大车库车位号读回不一致，已撤销该库本次修改");
                        if (Number(payload, "familyReviewId", 0) > 0 && Number(after, "Car_Zt", -1) != 1)
                            throw new InvalidOperationException("亲情车审核开通后车辆状态读回不一致，已撤销本次操作");
                        transaction.Commit();
                        results.Add(new Dictionary<string, object> {
                            { "database", database },
                            { "existed", before != null },
                            { "changed", before == null || profileChanged || Value(before, "P_Effective") != Value(after, "P_Effective") || Value(before, "P_Spaces") != Value(after, "P_Spaces") },
                            { "parkingSpace", Value(after, "P_Spaces") },
                            { "issueId", Value(after, "P_id") },
                            { "effective", Value(after, "P_Effective") },
                            { "download", Value(after, "P_Download") }
                            , { "state", Number(after, "Car_Zt", -1) }
                        });
                    }
                }
            }
            return new Dictionary<string, object> { { "verified", true }, { "plate", plate }, { "garages", String.Join(",", requested.ToArray()) }, { "databases", results } };
        }

        private static bool SyncGarageProfile(SqlConnection connection, SqlTransaction transaction, List<ParkingColumn> columns,
            Dictionary<string, object> source, Dictionary<string, object> vehicle, Dictionary<string, object> payload, out string expectedOwnerId)
        {
            var desired = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) {
                { "owner_Name", LegacyOwnerRoom(payload) }, { "owner_Add", Value(payload, "ownerAddress") },
                { "owner_Tel", Clean(Value(payload, "ownerPhone")) }
            };
            var nameColumn = ResolveOwnerColumn(columns, "name", null);
            if (nameColumn != null) desired[nameColumn.Name] = Clean(Value(payload, "ownerName"));
            var ownerId = Value(vehicle, "Owner_ID");
            expectedOwnerId = ownerId;
            var owner = ReadBindingOwner(connection, transaction, ownerId);
            var desiredRoom = desired["owner_Name"];
            var oldBinding = Value(owner, "owner_Name") ?? "";
            if (Regex.IsMatch(desiredRoom, @"^(198|228)/\d{1,2}/\d{2,4}$") && oldBinding != desiredRoom)
            {
                desired["owner_Name"] = oldBinding.StartsWith(desiredRoom + "/", StringComparison.Ordinal) &&
                    Regex.IsMatch(oldBinding.Substring(desiredRoom.Length + 1), @"^\d+$")
                    ? oldBinding : NextBindingRoom(desiredRoom, LockedBindingNames(connection, transaction, desiredRoom));
            }
            bool changed = false;
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                var assignments = new List<string>();
                foreach (var entry in desired.Where(pair => pair.Value != null))
                {
                    var column = columns.First(c => c.Name.Equals(entry.Key, StringComparison.OrdinalIgnoreCase));
                    AddOwnerAssignment(command, assignments, column, "field" + assignments.Count, Value(owner, entry.Key), entry.Value);
                }
                if (assignments.Count > 0)
                {
                    command.CommandText = "UPDATE dbo.P_Owner SET " + String.Join(",", assignments.ToArray()) +
                        " WHERE UserID=@owner AND NOT EXISTS (SELECT 1 FROM dbo.Car_Issue WHERE Owner_ID=@owner AND P_id<>@issue); SELECT @@ROWCOUNT";
                    Add(command, "@owner", SqlDbType.Int, 0, ownerId);
                    Add(command, "@issue", SqlDbType.Int, 0, vehicle["P_id"]);
                    if (Convert.ToInt32(command.ExecuteScalar()) == 0)
                    {
                        // Shared owner: give only this vehicle its own binding, keeping the other vehicles intact.
                        var room = CanonicalBindingRoom(LegacyOwnerRoom(payload));
                        var bindingName = NextBindingRoom(room, LockedBindingNames(connection, transaction, room));
                        ownerId = InsertBindingOwner(connection, transaction, bindingName, desired["owner_Add"] ?? room,
                            desired["owner_Tel"] ?? Value(owner, "owner_Tel") ?? "", "PMS授权");
                        using (var bind = Procedure(connection, transaction, "Up_PakIssue"))
                        {
                            AddBindingProcedureParameters(bind, vehicle, bindingName);
                            bind.ExecuteNonQuery();
                        }
                        var rebound = ReadBindingVehicle(connection, transaction, Value(vehicle, "P_plate"));
                        if (Value(rebound, "Owner_ID") != ownerId || Value(rebound, "P_id") != Value(vehicle, "P_id"))
                            throw new InvalidOperationException("授权车辆换绑读回不一致");
                        foreach (var key in new[] { "End_Time", "Sart_Time", "Car_Money", "Car_Deposit", "Car_Zt", "Car_ID", "P_Color", "Car_Lei", "Car_Beand", "Car_Brand", "P_note", "P_Spaces", "P_Effective", "P_Download" })
                            if (Value(vehicle, key) != Value(rebound, key))
                                throw new InvalidOperationException("授权换绑意外改变车辆字段 " + key);
                        expectedOwnerId = ownerId;
                        desired["owner_Name"] = bindingName;
                        if (nameColumn != null && desired[nameColumn.Name] != null)
                        using (var updateName = connection.CreateCommand())
                        {
                            updateName.Transaction = transaction;
                            updateName.CommandText = "UPDATE dbo.P_Owner SET " + QuoteColumn(nameColumn.Name) + "=@name WHERE UserID=@id";
                            Add(updateName, "@name", SqlDbType.NVarChar, 100, desired[nameColumn.Name]);
                            Add(updateName, "@id", SqlDbType.Int, 0, ownerId);
                            updateName.ExecuteNonQuery();
                        }
                    }
                    var verified = ReadBindingOwner(connection, transaction, ownerId);
                    if (desired.Any(pair => pair.Value != null && Clean(Value(verified, pair.Key)) != Clean(pair.Value)))
                        throw new InvalidOperationException("旧库住户资料读回不一致或该住户由其他车辆共用，请核对");
                    changed = true;
                }
            }
            if (Object.Equals(vehicle["Sart_Time"], source["Sart_Time"]) && Object.Equals(vehicle["End_Time"], source["End_Time"])) return changed;
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = "UPDATE dbo.Car_Issue SET Sart_Time=@start,End_Time=@end WHERE P_id=@issue AND P_plate=@plate";
                Add(command, "@start", SqlDbType.DateTime, 0, source["Sart_Time"]);
                Add(command, "@end", SqlDbType.DateTime, 0, source["End_Time"]);
                Add(command, "@issue", SqlDbType.Int, 0, vehicle["P_id"]);
                Add(command, "@plate", SqlDbType.VarChar, 50, vehicle["P_plate"]);
                command.ExecuteNonQuery();
            }
            return true;
        }

        private static void DeleteGaragePlate(SqlConnection connection, SqlTransaction transaction, string plate,
            string admin, int refund, int depositRefund)
        {
            using (var command = Procedure(connection, transaction, "Add_Del_Plate"))
            {
                Add(command, "@P_plate", SqlDbType.VarChar, 50, plate);
                Add(command, "@Up_moey", SqlDbType.Int, 0, refund);
                Add(command, "@Up_Yajin", SqlDbType.Int, 0, depositRefund);
                Add(command, "@Admin", SqlDbType.VarChar, 20, admin);
                command.ExecuteNonQuery();
            }
        }

        internal static string SelectedMainSpace(Dictionary<string, object> payload, ISet<string> requested, string database)
        {
            // 旧任务保持原值；人防编号不得写到本地大车库字段，一期车位不受影响。
            if (Number(payload, "spaceSelection", 0) != 1 || database != "parking2" || !requested.Contains("main")) return null;
            object raw;
            var numbers = payload.TryGetValue("garageNumbers", out raw) ? raw as IDictionary<string, object> : null;
            var number = numbers != null && numbers.TryGetValue("main", out raw) ? Convert.ToString(raw).Trim() : "";
            if (number.Length == 0 || System.Text.Encoding.GetEncoding(936).GetByteCount(number) > 20)
                throw new InvalidOperationException("二期大车库必须选择有效车位号（旧库字段最多20字节）");
            return number;
        }

        private static void InsertVehicleCopy(SqlConnection connection, SqlTransaction transaction, Dictionary<string, object> source,
            Dictionary<string, object> payload, string database, ISet<string> requested, string admin)
        {
            using (var command = Procedure(connection, transaction, "AddIssue"))
            {
                Add(command, "@owner_Name", SqlDbType.VarChar, 20, LegacyOwnerRoom(payload));
                Add(command, "@owner_Add", SqlDbType.VarChar, 80, Value(payload, "ownerAddress") ?? LegacyOwnerRoom(payload));
                Add(command, "@owner_Tel", SqlDbType.VarChar, 80, Value(payload, "ownerPhone") ?? "");
                Add(command, "@owner_Sex", SqlDbType.Int, 0, 0);
                Add(command, "@owner_depa", SqlDbType.VarChar, 50, "PMS");
                Add(command, "@Owner_Image", SqlDbType.VarChar, 80, "");
                Add(command, "@P_plate", SqlDbType.VarChar, 50, Value(source, "P_plate"));
                Add(command, "@P_Color", SqlDbType.VarChar, 10, Value(source, "P_Color") ?? "蓝");
                Add(command, "@Car_Lei", SqlDbType.Int, 0, NumberFromObject(source.ContainsKey("Car_Lei") ? source["Car_Lei"] : null, 1));
                Add(command, "@Sart_Time", SqlDbType.DateTime, 0, DateFromObject(source.ContainsKey("Sart_Time") ? source["Sart_Time"] : null, DateTime.Today));
                Add(command, "@End_Time", SqlDbType.DateTime, 0, DateFromObject(source.ContainsKey("End_Time") ? source["End_Time"] : null, DateTime.Today));
                Add(command, "@Car_ID", SqlDbType.VarChar, 20, Value(source, "Car_ID") ?? "0000000000");
                Add(command, "@Car_Brand", SqlDbType.VarChar, 20, Value(source, "Car_Beand") ?? Value(source, "Car_Brand") ?? Value(payload, "identity") ?? "住户车");
                Add(command, "@Car_Money", SqlDbType.Float, 0, 0);
                Add(command, "@Car_Deposit", SqlDbType.Float, 0, 0);
                Add(command, "@Car_Zt", SqlDbType.Int, 0, Number(payload, "familyReviewId", 0) > 0 ? 1 : NumberFromObject(source.ContainsKey("Car_Zt") ? source["Car_Zt"] : null, 1));
                Add(command, "@P_note", SqlDbType.VarChar, 200, Value(source, "P_note") ?? AppendPmsSource(null));
                Add(command, "@P_Admin", SqlDbType.VarChar, 20, admin);
                Add(command, "@P_Spaces", SqlDbType.VarChar, 20, SelectedMainSpace(payload, requested, database) ?? Value(source, "P_Spaces") ?? "");
                Add(command, "@P_Effective", SqlDbType.VarChar, 256, ApplyGarageSelection(ZeroBits(), requested, database));
                Add(command, "@P_Download", SqlDbType.VarChar, 256, ZeroBits());
                command.ExecuteNonQuery();
            }
        }

        private static Dictionary<string, object> TryReadBindingVehicle(SqlConnection connection, SqlTransaction transaction, string plate)
        {
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = "SELECT * FROM dbo.Car_Issue WITH (UPDLOCK,HOLDLOCK) WHERE P_plate=@plate";
                Add(command, "@plate", SqlDbType.VarChar, 50, plate);
                using (var reader = command.ExecuteReader())
                {
                    if (!reader.Read()) return null;
                    var row = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                    for (var i = 0; i < reader.FieldCount; i++) row[reader.GetName(i)] = reader.IsDBNull(i) ? null : reader.GetValue(i);
                    if (reader.Read()) throw new InvalidOperationException("车辆不唯一，已停止操作");
                    return row;
                }
            }
        }

        private static Dictionary<string, object> ReadBindingVehicle(SqlConnection connection, SqlTransaction transaction, string plate)
        {
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = "SELECT * FROM dbo.Car_Issue WITH (UPDLOCK,HOLDLOCK) WHERE P_plate=@plate";
                Add(command, "@plate", SqlDbType.VarChar, 50, plate);
                return ReadSingleBindingRow(command, "车辆");
            }
        }

        private static Dictionary<string, object> ReadBindingOwner(SqlConnection connection, SqlTransaction transaction, string id)
        {
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = "SELECT * FROM dbo.P_Owner WHERE UserID=@id";
                Add(command, "@id", SqlDbType.VarChar, 30, id);
                return ReadSingleBindingRow(command, "旧库住户");
            }
        }

        private static Dictionary<string, object> ReadSingleBindingRow(SqlCommand command, string label)
        {
            using (var reader = command.ExecuteReader())
            {
                if (!reader.Read()) throw new InvalidOperationException(label + "不存在，请重新查询");
                var row = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                for (var i = 0; i < reader.FieldCount; i++) row[reader.GetName(i)] = reader.IsDBNull(i) ? null : reader.GetValue(i);
                if (reader.Read()) throw new InvalidOperationException(label + "不唯一，已停止操作");
                return row;
            }
        }

        private static Dictionary<string, object> BindingResult(Dictionary<string, object> vehicle, Dictionary<string, object> previous, Dictionary<string, object> target, string previousId, string targetId)
        {
            return new Dictionary<string, object> { { "verified", true }, { "plate", Value(vehicle, "P_plate") }, { "issueId", Value(vehicle, "P_id") },
                { "previousOwnerId", previousId }, { "targetOwnerId", targetId }, { "previousRoom", BindingRoom(previous) },
                { "previousPhone", Value(previous, "owner_Tel") }, { "targetRoom", BindingRoom(target) }, { "targetPhone", Value(target, "owner_Tel") } };
        }

        private static SqlCommand Procedure(SqlConnection connection, string name)
        {
            var command = connection.CreateCommand(); command.CommandType = CommandType.StoredProcedure; command.CommandText = "dbo." + name; command.CommandTimeout = 30; return command;
        }

        private static SqlCommand Procedure(SqlConnection connection, SqlTransaction transaction, string name)
        {
            var command = Procedure(connection, name);
            command.Transaction = transaction;
            return command;
        }

        private static void Add(SqlCommand command, string name, SqlDbType type, int size, object value)
        {
            var parameter = size > 0 ? command.Parameters.Add(name, type, size) : command.Parameters.Add(name, type);
            parameter.Value = value ?? DBNull.Value;
        }

        private static string Value(Dictionary<string, object> values, string key)
        {
            object value; return values != null && values.TryGetValue(key, out value) && value != null ? Convert.ToString(value, CultureInfo.InvariantCulture) : null;
        }

        private static string LegacyOwnerRoom(Dictionary<string, object> values)
        {
            var room = Clean(Value(values, "ownerRoom")) ?? Clean(Value(values, "ownerAddress"));
            if (room == null)
                throw new InvalidOperationException("旧停车系统的 owner_Name 保存房号，本次操作缺少房号，已停止写入");
            return room;
        }

        private static int Number(Dictionary<string, object> values, string key, int fallback)
        {
            int value; return Int32.TryParse(Value(values, key), out value) ? value : fallback;
        }

        private static double NumberDecimal(Dictionary<string, object> values, string key, double fallback)
        {
            double value; return Double.TryParse(Value(values, key), NumberStyles.Any, CultureInfo.InvariantCulture, out value) ? value : fallback;
        }

        private static DateTime DateValue(Dictionary<string, object> values, string key, DateTime fallback)
        {
            DateTime value; return DateTime.TryParse(Value(values, key), CultureInfo.InvariantCulture, DateTimeStyles.None, out value) ? value : fallback;
        }

        private static string ZeroBits() { return new String('0', 256); }

        internal static ISet<string> RequestedGarageKeys(Dictionary<string, object> payload)
        {
            var result = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            object raw;
            if (payload != null && payload.TryGetValue("garages", out raw) && raw is IEnumerable && !(raw is string))
                foreach (var item in (IEnumerable)raw) AddGarageKey(result, Convert.ToString(item, CultureInfo.InvariantCulture));
            if (payload != null && payload.TryGetValue("garageKeys", out raw) && raw is IEnumerable && !(raw is string))
                foreach (var item in (IEnumerable)raw) AddGarageKey(result, Convert.ToString(item, CultureInfo.InvariantCulture));
            var text = Value(payload, "garages") ?? Value(payload, "garageKeys");
            if (!String.IsNullOrWhiteSpace(text) && text.IndexOf("System.", StringComparison.OrdinalIgnoreCase) < 0)
                foreach (var item in text.Split(new[] { ',', ';', '|', ' ' }, StringSplitOptions.RemoveEmptyEntries)) AddGarageKey(result, item);
            return result;
        }

        private static void AddGarageKey(ISet<string> result, string value)
        {
            var key = Clean(value);
            if (key == null || String.Equals(key, "civil", StringComparison.OrdinalIgnoreCase)) return;
            if (!String.Equals(key, "phase1", StringComparison.OrdinalIgnoreCase) &&
                !String.Equals(key, "phase2", StringComparison.OrdinalIgnoreCase) &&
                !String.Equals(key, "main", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("不支持的车库授权：" + key);
            result.Add(key.ToLowerInvariant());
        }

        internal static string ApplyGarageSelectionForTest(string current, IEnumerable<string> selected, string database)
        {
            return ApplyGarageSelection(current, new HashSet<string>(selected, StringComparer.OrdinalIgnoreCase), database);
        }

        private static string ApplyGarageSelection(string current, ISet<string> selected, string database)
        {
            var bits = NormalizeBits(current);
            foreach (var channel in ManagedGarageChannels(database)) bits[channel - 1] = '0';
            foreach (var key in RequestedGaragesForDatabase(selected, database))
                foreach (var channel in GarageChannels(key)) bits[channel - 1] = '1';
            return new String(bits);
        }

        private static string ClearManagedDownload(string current, string database)
        {
            var bits = NormalizeBits(current);
            foreach (var channel in ManagedGarageChannels(database)) bits[channel - 1] = '0';
            return new String(bits);
        }

        private static char[] NormalizeBits(string value)
        {
            var bits = ZeroBits().ToCharArray();
            if (!String.IsNullOrEmpty(value))
            {
                for (var i = 0; i < value.Length && i < bits.Length; i++)
                    bits[i] = value[i] == '1' ? '1' : '0';
            }
            return bits;
        }

        private static IEnumerable<string> RequestedGaragesForDatabase(ISet<string> selected, string database)
        {
            if (String.Equals(database, "parking1", StringComparison.OrdinalIgnoreCase))
            {
                if (selected.Contains("phase1")) yield return "phase1";
                yield break;
            }
            if (selected.Contains("phase2")) yield return "phase2";
            if (selected.Contains("main")) yield return "main";
        }

        private static IEnumerable<int> ManagedGarageChannels(string database)
        {
            if (String.Equals(database, "parking1", StringComparison.OrdinalIgnoreCase))
            {
                foreach (var channel in GarageChannels("phase1")) yield return channel;
                yield break;
            }
            foreach (var channel in GarageChannels("phase2")) yield return channel;
            foreach (var channel in GarageChannels("main")) yield return channel;
        }

        private static IEnumerable<int> GarageChannels(string key)
        {
            if (String.Equals(key, "phase1", StringComparison.OrdinalIgnoreCase)) return new[] { 5, 7 };
            if (String.Equals(key, "phase2", StringComparison.OrdinalIgnoreCase)) return new[] { 9, 11, 13 };
            if (String.Equals(key, "main", StringComparison.OrdinalIgnoreCase)) return new[] { 15, 17, 19, 21 };
            return new int[0];
        }

        private static void AssertGarageSelection(Dictionary<string, object> vehicle, ISet<string> selected, string database)
        {
            var effective = new String(NormalizeBits(Value(vehicle, "P_Effective")));
            foreach (var key in RequestedGaragesForDatabase(new HashSet<string>(new[] { "phase1", "phase2", "main" }, StringComparer.OrdinalIgnoreCase), database))
            {
                var hasAny = GarageChannels(key).Any(delegate(int channel) { return effective[channel - 1] == '1'; });
                var expected = selected.Contains(key);
                if (hasAny != expected) throw new InvalidOperationException(database + " 车库授权 " + key + " 写入后读回不一致，已回滚");
            }
        }

        private static int NumberFromObject(object value, int fallback)
        {
            int result; return value != null && Int32.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), out result) ? result : fallback;
        }

        private static DateTime DateFromObject(object value, DateTime fallback)
        {
            if (value is DateTime) return (DateTime)value;
            DateTime result; return value != null && DateTime.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), CultureInfo.InvariantCulture, DateTimeStyles.None, out result) ? result : fallback;
        }

        private static string SqlDay(object date)
        {
            return date == null || date == DBNull.Value ? null : Convert.ToDateTime(date).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        }

        internal static DateTime RequiredDay(Dictionary<string, object> payload, string key)
        {
            DateTime result;
            if (!DateTime.TryParseExact(Value(payload, key), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out result))
                throw new InvalidOperationException("日期格式错误：" + key);
            // The vendor accepts an inclusive end day. Never let SQL datetime
            // rounding carry the last instant into the following day.
            return key == "endDate" || key == "restoreEndDate" || key == "familyTypeExpiryDate"
                ? result.AddHours(23).AddMinutes(59).AddSeconds(59) : result;
        }

        private static Dictionary<string, object> VerifyVehicle(SqlConnection connection, string plate, string label, SqlTransaction transaction = null, DateTime? expectedEnd = null)
        {
            using (var check = connection.CreateCommand())
            {
                check.Transaction = transaction;
                check.CommandText = "SELECT TOP 1 P_id, P_plate, Sart_Time, End_Time, Car_Zt, P_Effective, P_Download FROM Car_Issue WHERE P_plate=@plate ORDER BY P_id DESC";
                Add(check, "@plate", SqlDbType.VarChar, 50, plate);
                using (var reader = check.ExecuteReader())
                {
                    if (!reader.Read()) throw new InvalidOperationException(label + "存储过程执行后未读回车牌");
                    var result = new Dictionary<string, object> { { "verified", true }, { "plate", Convert.ToString(reader["P_plate"]) }, { "issueId", Convert.ToString(reader["P_id"]) } };
                    if (expectedEnd.HasValue && !Object.Equals(reader["End_Time"], expectedEnd.Value))
                        throw new InvalidOperationException(label + "截止时间回读不一致，已停止本次操作");
                    result["startDate"] = SqlDay(reader["Sart_Time"]);
                    if (!reader.IsDBNull(reader.GetOrdinal("End_Time"))) result["endDate"] = Convert.ToDateTime(reader["End_Time"]).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
                    if (!reader.IsDBNull(reader.GetOrdinal("P_Effective"))) result["effective"] = Convert.ToString(reader["P_Effective"]);
                    if (!reader.IsDBNull(reader.GetOrdinal("P_Download"))) result["download"] = Convert.ToString(reader["P_Download"]);
                    result["state"] = reader.IsDBNull(reader.GetOrdinal("Car_Zt")) ? -1 : Convert.ToInt32(reader["Car_Zt"], CultureInfo.InvariantCulture);
                    return result;
                }
            }
        }

        private static Dictionary<string, object> RestoreParkingValidity(SqlConnection connection, ParkingOperationTask task, string plate)
        {
            var policy = task.expected["validityReversal"] as Dictionary<string, object>;
            if (policy == null || !String.Equals(plate, Value(policy, "plate"), StringComparison.Ordinal))
                throw new InvalidOperationException("有效期回退与原车牌不一致");
            var end = RequiredDay(policy, "restoreEndDate");
            var applied = RequiredDay(policy, "appliedEndDate");
            var start = RequiredDay(policy, "expectedStartDate");
            using (var transaction = connection.BeginTransaction(IsolationLevel.Serializable))
            {
                var before = ReadBindingVehicle(connection, transaction, plate);
                AssertVehicleRecord(task, before);
                if (SqlDay(before["Sart_Time"]) != SqlDay(start) || start > end)
                    throw new InvalidOperationException("现场开始日期已变化，请人工核对有效期");
                using (var check = connection.CreateCommand())
                {
                    check.Transaction = transaction;
                    check.CommandText = "SELECT TOP 1 ID FROM P_moneyKeep WHERE Issue_ID=@id AND P_plate=@plate ORDER BY ID DESC";
                    Add(check, "@id", SqlDbType.Int, 0, before["P_id"]);
                    Add(check, "@plate", SqlDbType.VarChar, 50, plate);
                    if (Convert.ToString(check.ExecuteScalar(), CultureInfo.InvariantCulture) != Value(policy, "legacyAuditId"))
                        throw new InvalidOperationException("现场停车续期流水已变化，请人工核对有效期");
                }
                var current = SqlDay(before["End_Time"]);
                if (current != SqlDay(applied) && current != SqlDay(end))
                    throw new InvalidOperationException("现场到期日与原续期写入值不一致，请人工核对有效期");
                if (!Object.Equals(before["End_Time"], end))
                {
                    using (var update = connection.CreateCommand())
                    {
                        update.Transaction = transaction;
                        update.CommandText = "UPDATE dbo.Car_Issue SET End_Time=@end WHERE P_id=@id AND P_plate=@plate";
                        Add(update, "@end", SqlDbType.DateTime, 0, end);
                        Add(update, "@id", SqlDbType.Int, 0, before["P_id"]);
                        Add(update, "@plate", SqlDbType.VarChar, 50, plate);
                        update.ExecuteNonQuery();
                    }
                }
                var after = ReadBindingVehicle(connection, transaction, plate);
                AssertVehicleRecord(task, after);
                foreach (var key in before.Keys)
                {
                    if (!after.ContainsKey(key) || !VehicleValueEquals(key.Equals("End_Time", StringComparison.OrdinalIgnoreCase) ? (object)end : before[key], after[key]))
                        throw new InvalidOperationException("有效期回退读回不一致：" + key);
                }
                if (Value(after, "P_Effective") != ZeroBits())
                {
                    RetireStaleChannels(connection, transaction, plate, DispatchBits(connection, transaction, task.database, plate, after));
                    PrepareCurrentChannels(connection, transaction, task.database, plate, after);
                }
                transaction.Commit();
                return new Dictionary<string, object> { { "verified", true }, { "validityRestored", true }, { "plate", plate },
                    { "issueId", Value(after, "P_id") }, { "endDate", SqlDay(after["End_Time"]) }, { "startDate", SqlDay(after["Sart_Time"]) },
                    { "previousEndDate", SqlDay(applied) }, { "effective", Value(after, "P_Effective") } };
            }
        }

        private static Dictionary<string, object> VerifyRenewalAudit(SqlConnection connection, string plate, string operatorName, int renewalType, int issueId, SqlTransaction transaction = null)
        {
            using (var check = connection.CreateCommand())
            {
                check.Transaction = transaction;
                // Palte_extend 的 type=5 是月租车延期；按本次类型和流水 ID 倒序取刚写入的一条。
                check.CommandText = @"SELECT TOP 1 ID, P_Admin, P_plate, type
FROM P_moneyKeep
WHERE P_plate=@plate AND type=@type AND P_Admin=@operator
  AND Issue_ID=@issueId
ORDER BY ID DESC";
                Add(check, "@plate", SqlDbType.VarChar, 50, plate);
                Add(check, "@type", SqlDbType.Int, 0, renewalType);
                Add(check, "@operator", SqlDbType.VarChar, 20, operatorName);
                Add(check, "@issueId", SqlDbType.Int, 0, issueId);
                using (var reader = check.ExecuteReader())
                {
                    if (!reader.Read()) return null;
                    return new Dictionary<string, object>
                    {
                        { "id", Convert.ToString(reader["ID"]) },
                        { "operator", Convert.ToString(reader["P_Admin"]) },
                        { "plate", Convert.ToString(reader["P_plate"]) },
                        { "type", Convert.ToString(reader["type"]) },
                    };
                }
            }
        }

        private static Dictionary<string, object> ExecuteMappedProcedure(SqlConnection connection, string procedure, Dictionary<string, object> payload, string plate, string admin, string label)
        {
            using (var command = Procedure(connection, procedure))
            {
                var parameters = ProcedureParameters(connection, procedure);
                AddMappedProcedureParameters(command, parameters, payload, plate, admin);
                command.ExecuteNonQuery();
            }
            return new Dictionary<string, object> { { "verified", true }, { "procedure", procedure }, { "message", label + "已提交，等待设备回执" } };
        }

        private static Dictionary<string, object> FinishStandaloneDispatch(SqlConnection connection, ParkingOperationTask task,
            Dictionary<string, object> receipt, string plate, string admin)
        {
            // Paid renewals have a separately persisted download task and retain the original charge reference.
            if (task.payload != null && !String.IsNullOrEmpty(Value(task.payload, "businessTxnNo"))) return receipt;
            try
            {
                var sent = new HashSet<int>();
                var verification = new Dictionary<string, object>(task.payload);
                verification["selectiveDownload"] = true;
                var issue = ExecuteDownloadVehicle(connection, verification, plate, admin, Value(receipt, "issueId"), null, sent, task.database);
                var confirmed = WaitForDownloadConfirmation(connection, plate, task.database, 60000, task.payload, admin, issue, sent);
                foreach (var field in confirmed) receipt[field.Key] = field.Value;
            }
            catch (Exception ex)
            {
                // The registration/charge has already committed. Only dispatch may be retried.
                receipt["deviceVerification"] = "unconfirmed";
                receipt["deviceError"] = ex.Message;
            }
            return receipt;
        }

        internal static HashSet<int> ParseRetryMachines(string list, int[] channels)
        {
            var result = new HashSet<int>();
            foreach (var text in list.Split(','))
            {
                int channel;
                if (!Int32.TryParse(text, out channel) || !channels.Contains(channel) || !result.Add(channel))
                    throw new InvalidOperationException("补发机号与当前授权不符");
            }
            return result;
        }

        internal static bool ShouldRepairChannel(Dictionary<int,string> receipts, HashSet<int> requested, int channel)
        {
            string state;
            return (requested == null || requested.Contains(channel)) && receipts.TryGetValue(channel, out state) && state == "failed";
        }

        private static string ExecuteDownloadVehicle(SqlConnection connection, Dictionary<string, object> payload, string plate, string admin,
            string originalIssue, HashSet<int> retryCandidates, HashSet<int> sent, string database)
        {
            using (var transaction = connection.BeginTransaction(IsolationLevel.Serializable))
            {
                var vehicle = ReadBindingVehicle(connection, transaction, plate);
                var issue = Value(vehicle, "P_id");
                if (!String.IsNullOrEmpty(originalIssue) && originalIssue != issue)
                    throw new InvalidOperationException("车辆记录已变更，已停止补发");
                var expectedEffective = Value(payload, "effective");
                if (!String.IsNullOrEmpty(expectedEffective) && expectedEffective != Value(vehicle, "P_Effective"))
                    throw new InvalidOperationException("旧库授权通道与本次任务不一致，已停止下发");
                if (Value(payload, "endDate") != null && !Object.Equals(RequiredDay(payload, "endDate"), vehicle["End_Time"]))
                    throw new InvalidOperationException("到期日已变更，已停止本次设备下发");
                var channels = ManagedDownloadChannels(Value(vehicle, "P_Effective"), database);
                var requested = Value(payload, "receiptRetryMachines");
                var dispatch=channels;
                if (requested == null && retryCandidates == null)
                {
                    var scope=DispatchBits(connection,transaction,database,plate,vehicle);
                    RetireStaleChannels(connection,transaction,plate,scope,database=="parking2" ? issue : null);
                    dispatch=ManagedDownloadChannels(scope,database);
                }
                var scoped = requested != null;
                if (scoped && (database != "parking2" || String.IsNullOrEmpty(expectedEffective) ||
                    String.IsNullOrEmpty(Value(payload, "endDate")) || String.IsNullOrEmpty(originalIssue)))
                    throw new InvalidOperationException("补发任务缺少绑定的二期登记或有效期");
                var eligible = scoped ? ParseRetryMachines(requested, channels) : null;
                var receipts = database == "parking2" && (scoped || retryCandidates != null)
                    ? ReadReceipts(connection, transaction, plate, issue, Value(vehicle, "P_Effective"), SqlDay(vehicle["End_Time"])) : null;
                foreach (var channel in dispatch)
                {
                    if (scoped) sent.Add(channel); // Verify all authorized channels, even those not written.
                    if (receipts != null && !ShouldRepairChannel(receipts, eligible, channel)) continue;
                    if (retryCandidates != null && (!retryCandidates.Contains(channel) ||
                        !CanRetryDownload(connection, transaction, plate, channel, issue))) continue;
                    using (var command = connection.CreateCommand())
                    {
                        command.Transaction = transaction;
                        command.CommandText = PrepareChannelSql;
                        Add(command, "@linked", SqlDbType.Bit, 0, !channels.Contains(channel));
                        Add(command, "@selective", SqlDbType.Bit, 0, String.Equals(Value(payload, "selectiveDownload"), "true", StringComparison.OrdinalIgnoreCase));
                        Add(command, "@plate", SqlDbType.VarChar, 50, plate);
                        Add(command, "@id", SqlDbType.Int, 0, vehicle["P_id"]);
                        Add(command, "@machine", SqlDbType.Int, 0, channel);
                        command.ExecuteNonQuery();
                    }
                    if(channels.Contains(channel)) sent.Add(channel);
                }
                transaction.Commit();
                return issue;
            }
        }

        // The legacy UI creates the plate release and a dated per-machine queue entry.
        // Add_DownloadCard by itself only resets state on existing rows, leaving stale dates.
        // Palte_extend reactivates every row for a plate, even retired channels.
        // Never consume a withdrawal, loss or cancellation as a successful download.
        // Palte_extend rewrites every queue row. Keep inactive withdrawals locked and
        // restore their original expiry and removal intent before the serializable commit.
        internal const string FamilyRenewalSql = @"
DECLARE @withdrawals TABLE(id int PRIMARY KEY, machine int, ends datetime, attempts int);
INSERT INTO @withdrawals
SELECT q.ID,q.Download_ID,q.D_Endtime,q.D_State FROM Car_Download q WITH(UPDLOCK,HOLDLOCK)
WHERE q.Plate=@P_plate AND q.Car_Zt=2 AND SUBSTRING(@bits,q.Download_ID,1)='0'
 AND SUBSTRING(@dispatch,q.Download_ID,1)='0'
 AND (EXISTS(SELECT 1 FROM P_System WHERE K_ID=q.Download_ID)
   OR (@phase2=1 AND q.Download_ID IN (23,25) AND q.D_State>=3))
 AND EXISTS(SELECT 1 FROM Car_Issue v JOIN Card_temp c ON v.Car_ID=c.Card_ID
     WHERE v.P_id=@issue AND v.P_plate=@P_plate AND c.Card_IC=q.Car_ID AND v.P_Effective=@bits)
 AND NOT EXISTS(SELECT 1 FROM Car_Release WHERE Pak_plate=@P_plate AND Pak_Release=q.Download_ID);
IF EXISTS(SELECT 1 FROM Car_Download q WHERE q.Plate=@P_plate AND
 (q.Download_ID IS NULL OR q.Download_ID NOT BETWEEN 1 AND LEN(@bits) OR
 (ISNULL(q.Car_Zt,-1) NOT IN (0,1) AND NOT EXISTS(SELECT 1 FROM @withdrawals w WHERE w.id=q.ID))))
 OR EXISTS(SELECT Download_ID FROM Car_Download WHERE Plate=@P_plate GROUP BY Download_ID HAVING COUNT(*)>1)
BEGIN RAISERROR('Ambiguous withdrawal',16,1); RETURN; END;
DELETE FROM Car_Download WHERE Plate=@P_plate AND Car_Zt IN(0,1) AND SUBSTRING(@dispatch,Download_ID,1)='0';
EXEC dbo.Palte_extend @P_plate=@P_plate,@type=@type,@P_money=@P_money,@End_Time=@End_Time,@P_Admin=@P_Admin;
UPDATE q SET Car_Zt=2,D_State=w.attempts,D_Endtime=w.ends FROM Car_Download q JOIN @withdrawals w
 ON w.id=q.ID AND w.machine=q.Download_ID WHERE q.Plate=@P_plate;
IF @@ROWCOUNT<>(SELECT COUNT(*) FROM @withdrawals)
BEGIN RAISERROR('Withdrawal changed',16,1); RETURN; END;";

        // Never grant access, discard a removal, or treat it as an active download.
        private const string InactiveRemoval = @"(ISNULL(q.Car_Zt,-1)=2 AND SUBSTRING(@bits,q.Download_ID,1)='0'
 AND (EXISTS(SELECT 1 FROM P_System WHERE K_ID=q.Download_ID) OR (q.Download_ID IN (23,25) AND ISNULL(q.D_State,-1)>=3))
 AND EXISTS(SELECT 1 FROM Car_Issue v JOIN Card_temp c ON c.Card_ID=v.Car_ID
 WHERE v.P_id=@issue AND v.P_plate=q.Plate AND c.Card_IC=q.Car_ID AND SUBSTRING(v.P_Effective,q.Download_ID,1)='0')
 AND NOT EXISTS(SELECT 1 FROM Car_Release WHERE Pak_plate=q.Plate AND Pak_Release=q.Download_ID))";

        internal const string RetireSql = @"
IF EXISTS (SELECT 1 FROM Car_Download WITH(UPDLOCK,HOLDLOCK) WHERE Plate=@plate AND
  (ISNULL(Car_Zt,-1) NOT IN (0,1) OR Download_ID IS NULL OR Download_ID NOT BETWEEN 1 AND LEN(@bits)))
BEGIN RAISERROR('Pending withdrawal or unknown channel',16,1); RETURN; END;
DELETE FROM Car_Download WHERE Plate=@plate AND Car_Zt IN (0,1) AND SUBSTRING(@bits,Download_ID,1)='0';";

        private static void RetireStaleChannels(SqlConnection connection, SqlTransaction transaction, string plate, string bits, string dispatchIssue=null)
        {
            if (String.IsNullOrWhiteSpace(plate) || bits == null || bits.Length != 256 || bits.Any(x => x != '0' && x != '1'))
                throw new InvalidOperationException("车牌或原授权不完整，未处理历史队列");
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = RetireSql;
                if (dispatchIssue!=null)
                {
                    command.CommandText = @"IF EXISTS(SELECT 1 FROM Car_Download q WITH(UPDLOCK,HOLDLOCK)
 WHERE q.Plate=@plate AND (q.Download_ID IS NULL OR q.Download_ID NOT BETWEEN 1 AND LEN(@bits)
 OR (ISNULL(q.Car_Zt,-1) NOT IN(0,1) AND NOT " + InactiveRemoval + @")))
BEGIN RAISERROR('Unresolved removal',16,1); RETURN; END;
DELETE FROM Car_Download WHERE Plate=@plate AND Car_Zt IN(0,1) AND SUBSTRING(@bits,Download_ID,1)='0';";
                    Add(command,"@issue",SqlDbType.Int,0,Int32.Parse(dispatchIssue,CultureInfo.InvariantCulture));
                }
                Add(command, "@plate", SqlDbType.VarChar, 50, plate);
                Add(command, "@bits", SqlDbType.VarChar, 256, bits);
                try { command.ExecuteNonQuery(); }
                catch (SqlException error)
                {
                    if (error.Number != 50000) throw;
                    throw new InvalidOperationException("存在待撤销任务或未知通道，请核对原车牌撤销回执，未覆盖旧任务");
                }
            }
        }

        // A registration is not visible to the field service until all steps commit.
        internal const string RegistrationChannelSql = @"
DECLARE @park int,@code int,@card varchar(20);
IF (SELECT COUNT(*) FROM Card_temp WHERE Card_ID=@cardId)<>1
BEGIN RAISERROR('Ambiguous plate card',16,1); RETURN; END;
SELECT @card=Card_IC FROM Card_temp WHERE Card_ID=@cardId;
IF NULLIF(@card,'') IS NULL OR LEFT(@card,2)='DE' OR
 (SELECT COUNT(*) FROM (SELECT DISTINCT c.Pak_ID,s.P_ID FROM P_System s JOIN P_syscom c ON c.PakUser=s.P_userID WHERE s.K_ID=@machine) mapping)<>1
BEGIN RAISERROR('Invalid card or machine mapping',16,1); RETURN; END;
SELECT @park=c.Pak_ID,@code=s.P_ID-1 FROM P_System s JOIN P_syscom c ON c.PakUser=s.P_userID WHERE s.K_ID=@machine;
EXEC dbo.Add_Release @plate,1,@machine,@park;
IF NOT EXISTS (SELECT 1 FROM Car_Release WHERE Pak_plate=@plate AND Pak_Release=@machine AND Pak_ID=@park AND Pak_CoedID=@code AND Pak_Status=1)
 OR EXISTS (SELECT 1 FROM Car_Release WHERE Pak_plate=@plate AND Pak_Release=@machine AND (ISNULL(Pak_ID,-1)<>@park OR ISNULL(Pak_CoedID,-1)<>@code OR ISNULL(Pak_Status,-1)<>1))
BEGIN RAISERROR('Invalid channel release',16,1); RETURN; END;
EXEC dbo.H_Add_DownloadCard @plate,@card,1,@machine,@starts,@ends,@type;
IF (SELECT COUNT(*) FROM Car_Download WHERE Plate=@plate AND Download_ID=@machine)<>1 OR NOT EXISTS
 (SELECT 1 FROM Car_Download WHERE Plate=@plate AND Download_ID=@machine AND Car_ID=@card AND Car_Zt=1 AND D_Stratime=@starts AND D_Endtime=@ends AND Car_Type=@type)
BEGIN RAISERROR('Registration queue mismatch',16,1); RETURN; END;";

        private static void PrepareRegistration(SqlConnection connection, SqlTransaction transaction, string database,
            string plate, string effective, Dictionary<string, object> payload, DateTime start, DateTime end)
        {
            if (start > end || effective.Length != 256 || effective.Any(x => x != '0' && x != '1') ||
                (effective.Contains("1") && DownloadMachineIds(effective).Except(ManagedGarageChannels(database)).Any()))
                throw new InvalidOperationException("日期范围或登记通道不正确，请核对");
            RetireStaleChannels(connection, transaction, plate, ZeroBits());
            using (var clear = connection.CreateCommand())
            {
                clear.Transaction = transaction;
                clear.CommandText = "DELETE FROM Car_Release WHERE Pak_plate=@plate";
                Add(clear, "@plate", SqlDbType.VarChar, 50, plate);
                clear.ExecuteNonQuery();
            }
            if (!effective.Contains("1")) return;
            foreach (var channel in DownloadMachineIds(effective))
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = RegistrationChannelSql;
                Add(command, "@cardId", SqlDbType.VarChar, 20, Value(payload, "carId") ?? "0000000000");
                Add(command, "@plate", SqlDbType.VarChar, 50, plate);
                Add(command, "@machine", SqlDbType.Int, 0, channel);
                Add(command, "@starts", SqlDbType.DateTime, 0, start);
                Add(command, "@ends", SqlDbType.DateTime, 0, end);
                Add(command, "@type", SqlDbType.Int, 0, Number(payload, "carType", 1));
                command.ExecuteNonQuery();
            }
        }

        private static void PrepareCurrentChannels(SqlConnection connection, SqlTransaction transaction, string database,
            string plate, Dictionary<string, object> row)
        {
            var bits = Value(row, "P_Effective");
            if (bits == ZeroBits()) return;
            foreach (var channel in ManagedDownloadChannels(DispatchBits(connection, transaction, database, plate, row), database))
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = PrepareChannelSql;
                Add(command, "@linked", SqlDbType.Bit, 0, bits[channel-1]=='0');
                Add(command, "@selective", SqlDbType.Bit, 0, true);
                Add(command, "@plate", SqlDbType.VarChar, 50, plate);
                Add(command, "@id", SqlDbType.Int, 0, row["P_id"]);
                Add(command, "@machine", SqlDbType.Int, 0, channel);
                command.ExecuteNonQuery();
            }
        }

        private static void WaitForWithdrawal(SqlConnection connection, string plate)
        {
            var deadline = DateTime.UtcNow.AddSeconds(45);
            using (var command = connection.CreateCommand())
            {
                command.CommandTimeout = 5;
                command.CommandText = @"SELECT (SELECT COUNT(*) FROM Car_Issue WHERE P_plate=@plate)
                   + (SELECT COUNT(*) FROM Car_Release WHERE Pak_plate=@plate)
                   + (SELECT COUNT(*) FROM Car_Download WHERE Plate=@plate)";
                Add(command, "@plate", SqlDbType.VarChar, 50, plate);
                do
                {
                    if (Convert.ToInt32(command.ExecuteScalar()) == 0) return;
                    Thread.Sleep(750);
                } while (DateTime.UtcNow < deadline);
            }
            throw new InvalidOperationException("登记已注销，但设备撤销尚未全部确认，请核对原任务，勿重复注销或新增");
        }

        internal static bool AllDownloadsConfirmed(int state, int outstanding, int missing)
        {
            return state == 0 && outstanding == 0 && missing == 0;
        }

        internal const string PrepareChannelSql = @"
DECLARE @park int,@code int,@card varchar(20),@starts datetime,@ends datetime,@type int;
IF (SELECT COUNT(*) FROM (SELECT DISTINCT c.Pak_ID,s.P_ID FROM P_System s JOIN P_syscom c ON c.PakUser=s.P_userID WHERE s.K_ID=@machine) mapping)<>1
BEGIN RAISERROR('Ambiguous machine mapping',16,1); RETURN; END;
SELECT @park=c.Pak_ID,@code=s.P_ID-1 FROM P_System s JOIN P_syscom c ON c.PakUser=s.P_userID WHERE s.K_ID=@machine;
IF (SELECT COUNT(*) FROM Car_Issue v JOIN Card_temp c ON c.Card_ID=v.Car_ID WHERE v.P_id=@id AND v.P_plate=@plate)<>1
BEGIN RAISERROR('Ambiguous plate card',16,1); RETURN; END;
SELECT @card=c.Card_IC,@starts=v.Sart_Time,@ends=v.End_Time,@type=v.Car_Lei FROM Car_Issue v JOIN Card_temp c ON c.Card_ID=v.Car_ID
 WHERE v.P_id=@id AND v.P_plate=@plate AND (SUBSTRING(v.P_Effective,@machine,1)='1'
 OR (@linked=1 AND @machine IN (9,11,13) AND SUBSTRING(v.P_Download,@machine,1)='1'
 AND (SUBSTRING(v.P_Effective,15,1)='1' OR SUBSTRING(v.P_Effective,17,1)='1' OR SUBSTRING(v.P_Effective,19,1)='1' OR SUBSTRING(v.P_Effective,21,1)='1')
 AND EXISTS(SELECT 1 FROM Car_Release WHERE Pak_plate=@plate AND Pak_Release=@machine AND Pak_Status=1)));
IF @card IS NULL OR LEFT(@card,2)='DE' OR @starts IS NULL OR @ends IS NULL OR @type IS NULL
BEGIN RAISERROR('Invalid plate or dates',16,1); RETURN; END;
DECLARE @hadRelease bit=0;
IF EXISTS(SELECT 1 FROM Car_Release WHERE Pak_plate=@plate AND Pak_Release=@machine) SET @hadRelease=1;
IF @hadRelease=0
 EXEC dbo.Add_Release @plate,1,@machine,@park;
IF EXISTS(SELECT 1 FROM Car_Release WHERE Pak_plate=@plate AND Pak_Release=@machine AND (ISNULL(Pak_Status,-1)<>1 OR ISNULL(Pak_ID,-1)<>@park OR ISNULL(Pak_CoedID,-1)<>@code)) OR NOT EXISTS
 (SELECT 1 FROM Car_Release WHERE Pak_plate=@plate AND Pak_Release=@machine AND Pak_ID=@park AND Pak_CoedID=@code AND Pak_Status=1)
BEGIN RAISERROR('Conflicting channel release',16,1); RETURN; END;
IF @selective=1 AND @hadRelease=1 AND (SELECT COUNT(*) FROM Car_Download WHERE Plate=@plate AND Download_ID=@machine)=1
 AND EXISTS(SELECT 1 FROM Car_Download WHERE Plate=@plate AND Download_ID=@machine AND Car_ID=@card
 AND D_Stratime=@starts AND D_Endtime=@ends AND Car_Type=@type AND
 ((Car_Zt=0 AND D_State=0) OR (Car_Zt=1 AND D_State IN(0,1,2)))) RETURN;
IF NOT EXISTS(SELECT 1 FROM Car_Download WHERE Plate=@plate AND Download_ID=@machine)
 EXEC dbo.H_Add_DownloadCard @plate,@card,1,@machine,@starts,@ends,@type;
ELSE BEGIN
 IF (SELECT COUNT(*) FROM Car_Download WHERE Plate=@plate AND Download_ID=@machine)<>1 OR NOT EXISTS
  (SELECT 1 FROM Car_Download WHERE Plate=@plate AND Download_ID=@machine AND Car_ID=@card AND Car_Zt IN(0,1))
 BEGIN RAISERROR('Conflicting queue or pending removal',16,1); RETURN; END;
 UPDATE Car_Download SET D_Stratime=@starts,D_Endtime=@ends,Car_Type=@type WHERE Plate=@plate AND Download_ID=@machine;
 EXEC dbo.Add_DownloadCard @plate,@card,1,@machine,@starts,@ends,@type;
END;
IF NOT EXISTS(SELECT 1 FROM Car_Download WHERE Plate=@plate AND Download_ID=@machine AND Car_ID=@card AND Car_Zt=1
 AND D_Stratime=@starts AND D_Endtime=@ends AND Car_Type=@type)
BEGIN RAISERROR('Pending queue verification failed',16,1); RETURN; END;";

        internal static int[] ManagedDownloadChannels(string effective, string database)
        {
            var managed = ManagedGarageChannels(database);
            var result = DownloadMachineIds(effective).Where(managed.Contains).ToArray();
            if (result.Length == 0) throw new InvalidOperationException("没有可下发的现行通道");
            return result;
        }

        // Commit the legacy mask only when each freshly queued row has been processed,
        // with the same plate, release, card and validity as the current registration.
        internal const string ConfirmChannelSql = @"
IF (SELECT COUNT(*) FROM Car_Download WHERE Plate=@plate AND Download_ID=@machine)<>1 OR
 EXISTS(SELECT 1 FROM Car_Release r WHERE r.Pak_plate=@plate AND r.Pak_Release=@machine AND (ISNULL(r.Pak_Status,-1)<>1 OR NOT EXISTS
 (SELECT 1 FROM P_System s JOIN P_syscom c ON c.PakUser=s.P_userID WHERE s.K_ID=@machine AND s.P_ID-1=r.Pak_CoedID AND c.Pak_ID=r.Pak_ID))) OR NOT EXISTS(
 SELECT 1 FROM Car_Issue v JOIN Card_temp c ON c.Card_ID=v.Car_ID
 JOIN Car_Download q ON q.Plate=v.P_plate AND q.Car_ID=c.Card_IC
 JOIN Car_Release r ON r.Pak_plate=v.P_plate AND r.Pak_Release=q.Download_ID
 JOIN P_System s ON s.K_ID=r.Pak_Release AND s.P_ID-1=r.Pak_CoedID
 JOIN P_syscom sysc ON sysc.PakUser=s.P_userID AND sysc.Pak_ID=r.Pak_ID
 WHERE v.P_id=@id AND v.P_plate=@plate AND q.Download_ID=@machine AND q.Car_Zt=0 AND q.D_State=0
 AND r.Pak_Status=1 AND q.D_Stratime=v.Sart_Time AND q.D_Endtime=v.End_Time AND q.Car_Type=v.Car_Lei
 AND SUBSTRING(v.P_Effective,@machine,1)='1' AND LEN(v.P_Download)=LEN(v.P_Effective)
 AND v.P_Download NOT LIKE '%[^01]%')
BEGIN RAISERROR('Channel receipt or registration changed',16,1); RETURN; END;
UPDATE Car_Issue SET P_Download=STUFF(P_Download,@machine,1,'1') WHERE P_id=@id AND P_plate=@plate AND SUBSTRING(P_Download,@machine,1)='0';";

        // Recheck under the same lock as the vendor procedure. A stale card, duplicate queue row,
        // completed download or pending deletion must never be reset as a retry.
        private static bool CanRetryDownload(SqlConnection connection, SqlTransaction transaction, string plate, int channel, string issue)
        {
            using (var check = connection.CreateCommand())
            {
                check.Transaction = transaction;
                check.CommandText = @"SELECT COUNT(*) FROM (
    SELECT MIN(Car_ID) AS card FROM dbo.Car_Download WITH (UPDLOCK,HOLDLOCK)
    WHERE Plate=@plate AND Download_ID=@machine
    HAVING COUNT(*)=1 AND MIN(Car_Zt)=1 AND MIN(D_State)>=3
) q WHERE EXISTS (SELECT 1 FROM dbo.Car_Issue v JOIN dbo.Card_temp c ON c.Card_ID=v.Car_ID
                  WHERE v.P_id=@issue AND v.P_plate=@plate AND c.Card_IC=q.card AND LEFT(c.Card_IC,2)<>'DE')";
                Add(check, "@plate", SqlDbType.VarChar, 50, plate);
                Add(check, "@machine", SqlDbType.Int, 0, channel);
                Add(check, "@issue", SqlDbType.VarChar, 50, issue);
                return Convert.ToInt32(check.ExecuteScalar()) == 1;
            }
        }

        internal static void AddDownloadProcedureParameters(SqlCommand command, IEnumerable<ProcedureParameter> parameters,
            Dictionary<string, object> vehicle, Dictionary<string, object> payload, string plate, string admin)
        {
            foreach (var item in parameters)
            {
                var parameter = new SqlParameter(item.Name, item.Type);
                if (item.Size != 0) parameter.Size = item.Size;
                if (item.IsOutput) parameter.Direction = ParameterDirection.Output;
                else
                {
                    var value = DownloadParameterValue(item.Name, vehicle, payload, plate, admin);
                    if (value == null) throw new InvalidOperationException(command.CommandText + " 参数 " + item.Name + " 无法从旧库车辆记录映射，已停止执行");
                    parameter.Value = value;
                }
                command.Parameters.Add(parameter);
            }
        }

        internal static int[] DownloadMachineIds(string effective)
        {
            if (String.IsNullOrEmpty(effective) || effective.Any(ch => ch != '0' && ch != '1'))
                throw new InvalidOperationException("未读到有效的通道授权位串，已停止下发");
            var result = effective.Select((ch, index) => ch == '1' ? index + 1 : 0).Where(id => id > 0).ToArray();
            if (result.Length == 0) throw new InvalidOperationException("该车牌没有已授权通道，已停止下发");
            return result;
        }

        private static object DownloadParameterValue(string parameterName, Dictionary<string, object> vehicle,
            Dictionary<string, object> payload, string plate, string admin)
        {
            var key = NormalizeName(parameterName);
            if (key == "downloadid") return Number(payload, "downloadid", 0) > 0 ? (object)Number(payload, "downloadid", 0) : null;
            if (key == "carid" || key == "car_id") return RawVehicleValue(vehicle, "Car_ID");
            if (key == "pid" || key == "p_id" || key == "issueid" || key == "issue_id") return RawVehicleValue(vehicle, "P_id");
            // 现场 Add_DownloadCard 使用 Car_Download 的 D_* 参数名，车辆主表却沿用
            // Sart_Time（历史拼写）/ End_Time。二者是同一业务日期，不能依赖同名列兜底。
            if (key == "dstratime" || key == "dstarttime" || key == "dsarttime" ||
                key == "stratime" || key == "starttime" || key == "sarttime")
                return RawVehicleValue(vehicle, "Sart_Time");
            if (key == "dendtime" || key == "endtime") return RawVehicleValue(vehicle, "End_Time");
            if (key.Contains("plate")) return plate;
            if (key.Contains("effective") || key.Contains("release")) return RawVehicleValue(vehicle, "P_Effective") ?? Value(payload, "effective");
            if (key.Contains("download")) return RawVehicleValue(vehicle, "P_Download") ?? Value(payload, "download");
            if (key.Contains("admin")) return admin;
            if (key.Contains("color")) return RawVehicleValue(vehicle, "P_Color");
            if (key.Contains("brand") || key.Contains("beand")) return RawVehicleValue(vehicle, "Car_Beand") ?? RawVehicleValue(vehicle, "Car_Brand");
            if (key.Contains("lei") || key.Contains("type")) return RawVehicleValue(vehicle, "Car_Lei");
            if (key.Contains("owner")) return RawVehicleValue(vehicle, "Owner_ID") ?? Value(payload, "ownerId");
            if (key.Contains("space")) return RawVehicleValue(vehicle, "P_Spaces");
            if (key.Contains("note")) return RawVehicleValue(vehicle, "P_note");
            // Add_DownloadCard 各现场版本参数不完全相同。已知语义参数仍按上面显式映射；
            // 其余参数仅在 Car_Issue 有同名列时原值传入，禁止臆造状态值或传 NULL。
            if (vehicle != null)
            {
                var matches = vehicle.Where(entry => NormalizeName(entry.Key) == key).Take(2).ToArray();
                if (matches.Length > 1)
                    throw new InvalidOperationException("旧库车辆字段 " + parameterName + " 对应多个列，已停止下发");
                if (matches.Length == 1 && matches[0].Value != null && matches[0].Value != DBNull.Value)
                    return matches[0].Value;
            }
            return Value(payload, key);
        }

        private static object RawVehicleValue(Dictionary<string, object> vehicle, string key)
        {
            object value;
            return vehicle != null && vehicle.TryGetValue(key, out value) && value != null && value != DBNull.Value ? value : null;
        }

        private static Dictionary<string, object> VerifyDownloadQueue(SqlConnection connection, string plate)
        {
            if (!ObjectExists(connection, "Car_Download", "U")) throw new InvalidOperationException("设备下载存储过程已执行，但未找到 Car_Download 队列表，无法核验");
            var columns = LoadColumns(connection, "dbo", "Car_Download");
            var plateColumn = columns.Select(delegate(ParkingColumn item) { return item.Name; }).FirstOrDefault(delegate(string name) { return IsPlateColumn(name); });
            if (String.IsNullOrWhiteSpace(plateColumn)) throw new InvalidOperationException("Car_Download 未识别到车牌列，无法核验设备下载任务");
            using (var command = connection.CreateCommand())
            {
                command.CommandText = "SELECT COUNT(*) FROM [dbo].[Car_Download] WITH (NOLOCK) WHERE CONVERT(NVARCHAR(100), " + QuoteColumn(plateColumn) + ")=@plate";
                Add(command, "@plate", SqlDbType.VarChar, 50, plate);
                var count = Convert.ToInt32(command.ExecuteScalar());
                if (count <= 0) throw new InvalidOperationException("设备下载存储过程执行后未在 Car_Download 找到该车牌任务");
                return new Dictionary<string, object> { { "verified", true }, { "deviceVerification", "queued" }, { "downloadRows", count }, { "message", "下载任务已写入 Car_Download，现场控制器回执需由设备状态继续核验" } };
            }
        }

        // Gate transit is a one-way dependency. Never infer garage access from surface parking.
        internal static int[] CameraChannels(string database, string effective, string download, IEnumerable<int> released)
        {
            var current = ManagedDownloadChannels(effective, database);
            if (database != "parking2" || !current.Any(GarageChannels("main").Contains) ||
                download == null || download.Length != 256 || download.Any(b => b != '0' && b != '1'))
                return current;
            return current.Union(GarageChannels("phase2").Intersect(released).Where(n => download[n-1] == '1'))
                .OrderBy(n => n).ToArray();
        }

        private static int[] MappedCameras(SqlConnection cn, SqlTransaction tx, string database, string plate, string effective, string download)
        {
            var mapped = new HashSet<int>();
            var released = new HashSet<int>();
            using (var cmd = cn.CreateCommand())
            {
                cmd.Transaction = tx;
                cmd.CommandTimeout = 5;
                cmd.CommandText = @"SELECT s.K_ID,s.Cam_IP,CASE WHEN
 EXISTS(SELECT 1 FROM Car_Release r JOIN P_syscom b ON b.Pak_ID=r.Pak_ID AND b.PakUser=s.P_UserID
 WHERE r.Pak_plate=@plate AND r.Pak_Release=s.K_ID AND r.Pak_Status=1 AND r.Pak_CoedID=s.P_ID-1)
 AND NOT EXISTS(SELECT 1 FROM Car_Release WHERE Pak_plate=@plate AND Pak_Release=s.K_ID AND ISNULL(Pak_Status,0)<>1)
 THEN 1 ELSE 0 END FROM P_System s WHERE s.K_ID IN (5,7,9,11,13,15,17,19,21)";
                Add(cmd, "@plate", SqlDbType.VarChar, 50, plate);
                using (var reader = cmd.ExecuteReader())
                while (reader.Read())
                {
                    var n = Convert.ToInt32(reader[0]);
                    if (!ManagedGarageChannels(database).Contains(n)) continue;
                    if (!mapped.Add(n) || Convert.ToString(reader[1]).Trim() != CameraIp(n))
                        throw new InvalidOperationException("相机地址或通道配置变化，请核对现场配置");
                    if (reader.GetInt32(2)==1) released.Add(n);
                }
            }
            var expected = CameraChannels(database,effective,download,released);
            if (expected.Any(n => !mapped.Contains(n))) throw new InvalidOperationException("未找到对应的现场相机");
            return expected;
        }

        private static string CameraIp(int n) { return "192.168.6." + (n-1).ToString(CultureInfo.InvariantCulture); }

        internal static bool CameraTimeMatches(string date, string time, DateTime expected)
        {
            return date == expected.ToString("yyyy/MM/dd", CultureInfo.InvariantCulture) &&
                time == expected.ToString("HH:mm:ss", CultureInfo.InvariantCulture);
        }

        private static class CameraSdk
        {
            private const string Library = @"C:\Program Files (x86)\高清自动识别停车管理系统V3\ice_ipcsdk.dll";
            private static readonly object Sync = new object();
            private static bool ready;
            [DllImport(Library, CallingConvention=CallingConvention.Cdecl)]
            private static extern void ICE_IPCSDK_Init();
            [DllImport(Library, CallingConvention=CallingConvention.Cdecl)]
            private static extern IntPtr ICE_IPCSDK_OpenDevice(string ip);
            [DllImport(Library, CallingConvention=CallingConvention.Cdecl)]
            private static extern void ICE_IPCSDK_Close(IntPtr handle);
            [DllImport(Library, CallingConvention=CallingConvention.Cdecl)]
            private static extern uint ICE_IPCSDK_FindWhiteItem(IntPtr handle, string plate,
                [Out] byte[] start, [Out] byte[] end, [Out] byte[] from, [Out] byte[] to,
                [Out] byte[] r1, [Out] byte[] r2, [Out] byte[] r3, [Out] byte[] r4);

            public static bool Matches(int n,string plate, DateTime start, DateTime end)
            {
                lock (Sync)
                {
                    if (!ready)
                    {
                        if (IntPtr.Size != 4 || System.Text.Encoding.Default.CodePage != 936 ||
                            !String.Equals(Environment.MachineName,"JS",StringComparison.OrdinalIgnoreCase))
                            throw new InvalidOperationException("当前工作站无法核对相机");
                        using (var stream = System.IO.File.OpenRead(Library))
                        using (var sha = System.Security.Cryptography.SHA256.Create())
                            if (BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","") != "5F48AEA65DD4C617DB72ABC65A23FB48A5AA7395DFD9DAC0F365E2CD7AB1027F")
                                throw new InvalidOperationException("相机组件已变化，请核对厂商版本");
                        ICE_IPCSDK_Init();
                        ready = true;
                    }
                }
                if (String.IsNullOrWhiteSpace(plate) || plate.IndexOf('\0')>=0 ||
                    System.Text.Encoding.Default.GetString(System.Text.Encoding.Default.GetBytes(plate))!=plate)
                    throw new InvalidOperationException("车牌编码无效");
                var handle = ICE_IPCSDK_OpenDevice(CameraIp(n));
                if (handle == IntPtr.Zero) throw new System.IO.IOException("相机暂时无法连接");
                try
                {
                    var b = Enumerable.Range(0,8).Select(_ => new byte[4096]).ToArray();
                    var rc = ICE_IPCSDK_FindWhiteItem(handle,plate,b[0],b[1],b[2],b[3],b[4],b[5],b[6],b[7]);
                    if (rc!=1) return false;
                    var s = b.Take(4).Select(x => System.Text.Encoding.ASCII.GetString(x,0,Array.IndexOf(x,(byte)0))).ToArray();
                    return CameraTimeMatches(s[0],s[2],start) && CameraTimeMatches(s[1],s[3],end);
                }
                finally { ICE_IPCSDK_Close(handle); }
            }
        }

        private static string DispatchBits(SqlConnection cn, SqlTransaction tx, string db, string plate, Dictionary<string,object> row)
        {
            var bits = Value(row,"P_Effective");
            if (db!="parking2" || bits==null || bits.Length!=256 || !GarageChannels("main").Any(n=>bits[n-1]=='1')) return bits;
            var expanded = bits.ToCharArray();
            foreach (var n in MappedCameras(cn,tx,db,plate,bits,Value(row,"P_Download"))) expanded[n-1]='1';
            return new String(expanded);
        }

        // SDK calls may block on one address. At most one live native read per camera;
        // no SQL lock during I/O and no forced close of an in-flight native handle.
        private static readonly object[] ProbeLocks = Enumerable.Range(0,257).Select(_=>new object()).ToArray();
        internal static Dictionary<int,string> ProbeCameras(IEnumerable<int> channels, Func<int,bool> matches, int timeoutMs=4500)
        {
            var tasks = channels.Distinct().ToDictionary(n=>n,n=>Task.Factory.StartNew(()=>{
                if(!Monitor.TryEnter(ProbeLocks[n])) return "timeout";
                try { return matches(n) ? "confirmed" : "cameraMismatch"; }
                catch(System.IO.IOException) { return "unreachable"; }
                catch(Exception) { return "unknown"; }
                finally { Monitor.Exit(ProbeLocks[n]); }
            },CancellationToken.None,TaskCreationOptions.LongRunning,TaskScheduler.Default));
            Task.WaitAll(tasks.Values.Cast<Task>().ToArray(),timeoutMs);
            return tasks.ToDictionary(x=>x.Key,x=>x.Value.IsCompleted ? x.Value.Result : "timeout");
        }

        private static void CheckCameraSnapshot(Dictionary<string,object> row, string id, string bits, DateTime start, DateTime end, bool allowPending=false)
        {
            if (Value(row,"P_id")!=id || Value(row,"P_Effective")!=bits || !Object.Equals(row["End_Time"],end) ||
                !Object.Equals(row["Sart_Time"],start) || (Number(row,"Car_Zt",-1)!=0 && !(allowPending && Number(row,"Car_Zt",-1)==1)))
                throw new InvalidOperationException("原车辆状态、授权或有效期变化，请重新核对");
        }

        // No camera I/O under SQL locks. One targeted vendor requeue at most; a successful
        // SQL download alone cannot acknowledge an offline camera or an old midnight expiry.
        private static bool OnlyInactiveRemovals(SqlConnection cn,SqlTransaction tx,string plate,string id,string bits)
        {
            using(var cmd=cn.CreateCommand())
            {
                cmd.Transaction=tx;
                cmd.CommandText=@"SELECT CASE WHEN COUNT(*)>0 AND COUNT(*)=SUM(CASE WHEN accepted=1 THEN 1 ELSE 0 END)
                    THEN 1 ELSE 0 END FROM (SELECT CASE WHEN "+InactiveRemoval+@" THEN 1 ELSE 0 END accepted
                    FROM Car_Download q WHERE q.Plate=@plate AND ISNULL(q.Car_Zt,-1)<>0) pending";
                Add(cmd,"@plate",SqlDbType.VarChar,50,plate);
                Add(cmd,"@issue",SqlDbType.Int,0,Int32.Parse(id,CultureInfo.InvariantCulture));
                Add(cmd,"@bits",SqlDbType.VarChar,256,bits);
                return Convert.ToInt32(cmd.ExecuteScalar())==1;
            }
        }

        private static int[] VerifyCameras(SqlConnection cn,string db,string plate,string id,string bits,DateTime start,DateTime end,bool repair)
        {
            var snapshot = VerifyVehicle(cn,plate,"核对相机",null,end);
            if (Value(snapshot,"issueId")!=id || Value(snapshot,"effective")!=bits || (Number(snapshot,"state",-1)!=0 &&
                !(db=="parking2" && Number(snapshot,"state",-1)==1 && OnlyInactiveRemovals(cn,null,plate,id,bits))))
                throw new InvalidOperationException("车辆授权已变化，请重新核对");
            var channels = MappedCameras(cn,null,db,plate,bits,Value(snapshot,"download"));
            var waiting = new HashSet<int>(channels);
            var deadline=DateTime.UtcNow.AddSeconds(24);
            bool first=true;
            do
            {
                var probes=ProbeCameras(waiting,n=>CameraSdk.Matches(n,plate,start,end));
                foreach(var item in probes) if(item.Value=="confirmed") waiting.Remove(item.Key);
                if(waiting.Count>0 && (!repair || DateTime.UtcNow>=deadline ||
                    !waiting.Any(n=>probes[n]=="cameraMismatch"))) break;
                using(var tx=cn.BeginTransaction(IsolationLevel.Serializable))
                {
                    var row=ReadBindingVehicle(cn,tx,plate);
                    CheckCameraSnapshot(row,id,bits,start,end,db=="parking2" && OnlyInactiveRemovals(cn,tx,plate,id,bits));
                    if (!channels.SequenceEqual(MappedCameras(cn,tx,db,plate,bits,Value(row,"P_Download"))))
                        throw new InvalidOperationException("通道放行记录已变化，未确认相机");
                    if(first && repair)
                    foreach(var n in waiting.Where(n=>probes[n]=="cameraMismatch"))
                    using(var command=cn.CreateCommand())
                    {
                        command.Transaction=tx;
                        command.CommandText=PrepareChannelSql;
                        Add(command,"@plate",SqlDbType.VarChar,50,plate);
                        Add(command,"@id",SqlDbType.Int,0,row["P_id"]);
                        Add(command,"@machine",SqlDbType.Int,0,n);
                        Add(command,"@linked",SqlDbType.Bit,0,bits[n-1]=='0');
                        Add(command,"@selective",SqlDbType.Bit,0,false);
                        command.ExecuteNonQuery();
                    }
                    if(waiting.Count==0 && repair)
                    using(var check=cn.CreateCommand())
                    {
                        check.Transaction=tx;
                        check.CommandText=@"SELECT Download_ID FROM Car_Download q JOIN Car_Issue v ON v.P_plate=q.Plate
                            JOIN Card_temp c ON c.Card_ID=v.Car_ID AND c.Card_IC=q.Car_ID
                            WHERE v.P_id=@id AND q.Plate=@plate AND q.Car_Zt=0 AND q.D_State=0
                            AND q.D_Stratime=v.Sart_Time AND q.D_Endtime=v.End_Time AND q.Car_Type=v.Car_Lei
                            AND (SELECT COUNT(*) FROM Car_Download d WHERE d.Plate=@plate AND d.Download_ID=q.Download_ID)=1";
                        Add(check,"@plate",SqlDbType.VarChar,50,plate);
                        Add(check,"@id",SqlDbType.Int,0,row["P_id"]);
                        var ok=new HashSet<int>();
                        using(var r=check.ExecuteReader()) while(r.Read()) ok.Add(Convert.ToInt32(r[0]));
                        foreach(var n in channels) if(!ok.Contains(n)) waiting.Add(n);
                    }
                    tx.Commit();
                }
                if(waiting.Count==0) return channels;
                first=false;
                Thread.Sleep(1300);
            } while(DateTime.UtcNow<deadline);
            throw new InvalidOperationException("相机有效期未全部确认，已保留原单，请勿重复续费");
        }

        private static Dictionary<string, object> WaitForDownloadConfirmation(SqlConnection connection, string plate, string database, int timeoutMs,
            Dictionary<string, object> payload, string admin, string issue, HashSet<int> sent)
        {
            var retried = new HashSet<int>();
            // Older queue schemas can still confirm downloads without supporting targeted retry.
            bool supportsRetry;
            using (var schema = connection.CreateCommand())
            {
                schema.CommandText = "SELECT CASE WHEN COL_LENGTH('dbo.Car_Download','D_State') IS NOT NULL AND COL_LENGTH('dbo.Card_temp','Card_IC') IS NOT NULL AND COL_LENGTH('dbo.Card_temp','Card_ID') IS NOT NULL THEN 1 ELSE 0 END";
                supportsRetry = Convert.ToInt32(schema.ExecuteScalar()) == 1;
            }
            var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            int[] missing = new int[0];
            var checkAt=DateTime.UtcNow.AddSeconds(4);
            var probedPartial=false;
            do
            {
                var vehicle = VerifyVehicle(connection, plate, "设备下载确认");
                if (issue != Value(vehicle, "issueId") || !sent.SetEquals(ManagedDownloadChannels(Value(vehicle, "effective"), database)))
                    throw new InvalidOperationException("回读时车辆登记或授权通道已变更，已停止确认");
                var confirmed = new HashSet<int>();
                var exhausted = new HashSet<int>();
                using (var command = connection.CreateCommand())
                {
                    command.CommandText = "SELECT Download_ID, CASE WHEN COUNT(*)=COUNT(Car_Zt) AND MIN(Car_Zt)=0 AND MAX(Car_Zt)=0 THEN 1 ELSE 0 END, " + (supportsRetry ? "CASE WHEN COUNT(*)=1 AND MIN(Car_Zt)=1 AND MIN(D_State)>=3 THEN 1 ELSE 0 END" : "0") + " FROM dbo.Car_Download WHERE Plate=@plate GROUP BY Download_ID";
                    Add(command, "@plate", SqlDbType.VarChar, 50, plate);
                    using (var reader = command.ExecuteReader())
                        while (reader.Read()) if (!reader.IsDBNull(0))
                        {
                            var channel = Convert.ToInt32(reader[0]);
                            if (reader.GetInt32(1) == 1) confirmed.Add(channel);
                            if (reader.GetInt32(2) == 1) exhausted.Add(channel);
                        }
                }
                var outstanding = -1;
                if (sent.Any(confirmed.Contains))
                {
                    using (var transaction = connection.BeginTransaction(IsolationLevel.Serializable))
                    {
                        var current = VerifyVehicle(connection, plate, "设备回执", transaction,
                            Value(payload, "endDate") == null ? (DateTime?)null : RequiredDay(payload, "endDate"));
                        if (issue != Value(current, "issueId") || Value(vehicle, "effective") != Value(current, "effective") ||
                            (Value(payload, "endDate") != null && Value(payload, "endDate") != Value(current, "endDate")))
                            throw new InvalidOperationException("登记、期限或通道已变更，设备回执未确认");
                        foreach (var channel in sent.Where(confirmed.Contains))
                        using (var command = connection.CreateCommand())
                        {
                            command.Transaction = transaction;
                            command.CommandText = ConfirmChannelSql;
                            Add(command, "@plate", SqlDbType.VarChar, 50, plate);
                            Add(command, "@id", SqlDbType.Int, 0, Convert.ToInt32(issue, CultureInfo.InvariantCulture));
                            Add(command, "@machine", SqlDbType.Int, 0, channel);
                            command.ExecuteNonQuery();
                        }
                        vehicle = VerifyVehicle(connection, plate, "逐机下载位", transaction);
                        using (var aggregate = connection.CreateCommand())
                        {
                            aggregate.Transaction = transaction;
                            aggregate.CommandText = "SELECT COUNT(*) FROM Car_Download q WHERE q.Plate=@plate AND ISNULL(q.Car_Zt,-1)<>0";
                            if (database=="parking2")
                            {
                                aggregate.CommandText += " AND NOT " + InactiveRemoval;
                                Add(aggregate,"@bits",SqlDbType.VarChar,256,Value(current,"effective"));
                                Add(aggregate,"@issue",SqlDbType.Int,0,Int32.Parse(issue,CultureInfo.InvariantCulture));
                            }
                            Add(aggregate, "@plate", SqlDbType.VarChar, 50, plate);
                            outstanding = Convert.ToInt32(aggregate.ExecuteScalar());
                        }
                        transaction.Commit();
                    }
                }
                missing = MissingDownloadMachineIds(Value(vehicle, "effective"), confirmed, Value(vehicle, "download"), database);
                if (AllDownloadsConfirmed(Number(vehicle, "state", -1), outstanding, missing.Length) ||
                    (database=="parking2" && missing.Length==0 && outstanding==0 && Number(vehicle,"state",-1)==1 &&
                     OnlyInactiveRemovals(connection,null,plate,issue,Value(vehicle,"effective"))))
                {
                    var cameraStart = RequiredDay(vehicle, "startDate");
                    var cameraEnd = RequiredDay(vehicle, "endDate");
                    var cameras = VerifyCameras(connection,database,plate,issue,Value(vehicle,"effective"),cameraStart,cameraEnd,
                        Value(payload,"receiptRetryMachines")==null);
                    return new Dictionary<string, object>
                    {
                        { "verified", true },
                        { "deviceVerification", "confirmed" },
                        { "plate", plate }, { "issueId", issue },
                        { "retryChannels", retried.OrderBy(id => id).ToArray() },
                        { "channelEvidenceVersion", 1 }, { "endDate", Value(vehicle, "endDate") },
                        { "effective", Value(vehicle, "effective") },
                        { "download", Value(vehicle, "download") },
                        { "cameraVerified", true }, { "cameraChannels", cameras },
                        { "cameraEnd", cameraEnd.ToString("yyyy-MM-dd HH:mm:ss",CultureInfo.InvariantCulture) },
                        { "message", "已逐台核对相机白名单及授权有效期" }
                    };
                }
                // A failed lane cannot keep a successfully queued but stale neighbour from
                // being checked and corrected. Never expand an explicitly scoped retry.
                if(!probedPartial && DateTime.UtcNow>=checkAt && Value(payload,"receiptRetryMachines")==null)
                {
                    probedPartial=true;
                    var partial=CheckPartialDownloads(connection,database,plate,issue,vehicle);
                    if(partial) break;
                }
                // A scoped repair never retries a second time inside the same task.
                if (Value(payload, "receiptRetryMachines") != null) exhausted.Clear();
                exhausted = RetryDownloadChannels(missing, sent, exhausted, retried);
                if (exhausted.Count > 0 && DateTime.UtcNow < deadline)
                    ExecuteDownloadVehicle(connection, payload, plate, admin, issue, exhausted, retried, database);
                if (DateTime.UtcNow < deadline) Thread.Sleep(2000);
            } while (DateTime.UtcNow < deadline);
            throw new InvalidOperationException("部分通道尚未确认。其他通道已独立下发，请查各通道回执，恢复连接后只重试未完成通道。");
        }

        private static bool CheckPartialDownloads(SqlConnection cn,string db,string plate,string id,Dictionary<string,object> snapshot)
        {
            var bits=Value(snapshot,"effective");
            var channels=MappedCameras(cn,null,db,plate,bits,Value(snapshot,"download"));
            var scope=ZeroBits().ToCharArray();
            foreach(var n in channels) scope[n-1]='1';
            var start=RequiredDay(snapshot,"startDate");
            var end=RequiredDay(snapshot,"endDate");
            var probes=ProbeCameras(channels,n=>CameraSdk.Matches(n,plate,start,end));
            using(var tx=cn.BeginTransaction(IsolationLevel.Serializable))
            {
                var row=ReadBindingVehicle(cn,tx,plate);
                CheckCameraSnapshot(row,id,bits,start,end,true);
                if(!channels.SequenceEqual(MappedCameras(cn,tx,db,plate,bits,Value(row,"P_Download"))))
                    throw new InvalidOperationException("授权通道已变化，请重新核对");
                var receipts=ReadReceipts(cn,tx,plate,id,bits,SqlDay(end),new String(scope));
                foreach(var n in channels.Where(n=>probes[n]=="cameraMismatch" &&
                    receipts.ContainsKey(n) && receipts[n]=="confirmed"))
                using(var cmd=cn.CreateCommand())
                {
                    cmd.Transaction=tx;
                    cmd.CommandText=PrepareChannelSql;
                    Add(cmd,"@plate",SqlDbType.VarChar,50,plate);
                    Add(cmd,"@id",SqlDbType.Int,0,row["P_id"]);
                    Add(cmd,"@machine",SqlDbType.Int,0,n);
                    Add(cmd,"@linked",SqlDbType.Bit,0,bits[n-1]=='0');
                    Add(cmd,"@selective",SqlDbType.Bit,0,false);
                    cmd.ExecuteNonQuery();
                }
                tx.Commit();
            }
            return probes.Values.Any(x=>x=="unreachable" || x=="timeout");
        }

        internal static HashSet<int> RetryDownloadChannels(int[] missing, HashSet<int> sent, HashSet<int> exhausted, HashSet<int> retried)
        {
            return new HashSet<int>(missing.Where(id => sent.Contains(id) && exhausted.Contains(id) && !retried.Contains(id)));
        }

        internal static int[] MissingDownloadMachineIds(string effective, HashSet<int> confirmed, string download, string database)
        {
            var authorized = DownloadMachineIds(effective);
            var managed = String.Equals(database, "parking1", StringComparison.OrdinalIgnoreCase)
                ? new HashSet<int>(GarageChannels("phase1"))
                : new HashSet<int>(GarageChannels("phase2").Concat(GarageChannels("main")));
            var targets = authorized.Where(managed.Contains).ToArray();
            if (targets.Length == 0) throw new InvalidOperationException("没有可确认的现行授权通道");
            var validBits = download != null && download.Length == effective.Length && download.All(bit => bit == '0' || bit == '1');
            return targets.Where(channel => !confirmed.Contains(channel) || !validBits || download[channel - 1] != '1').ToArray();
        }

        internal sealed class ProcedureParameter { public string Name; public SqlDbType Type; public int Size; public bool IsOutput; }

        // SQL Server 2008 R2 的 sys.parameters 没有 is_nullable。
        // 可为 NULL 也不代表可省略参数；无法映射的输入必须停止，不能默认传 NULL 执行。
        internal const string ProcedureParametersSql = "SELECT p.name, t.name, p.max_length, p.is_output FROM sys.parameters p JOIN sys.types t ON p.user_type_id=t.user_type_id WHERE p.object_id=OBJECT_ID(@name) AND p.parameter_id>0 ORDER BY p.parameter_id";

        internal static List<ProcedureParameter> ReadProcedureParameters(IDataReader reader)
        {
            var result = new List<ProcedureParameter>();
            while (reader.Read())
            {
                var type = SqlType(reader.GetString(1));
                var size = (int)reader.GetInt16(2);
                // 目录中的长度是字节；SqlParameter 的 Unicode 长度按字符，MAX 保留 -1。
                if (size > 0 && (type == SqlDbType.NVarChar || type == SqlDbType.NChar)) size /= 2;
                result.Add(new ProcedureParameter { Name = reader.GetString(0), Type = type, Size = size, IsOutput = reader.GetBoolean(3) });
            }
            return result;
        }

        internal static void AddMappedProcedureParameters(SqlCommand command, IEnumerable<ProcedureParameter> parameters,
            Dictionary<string, object> payload, string plate, string admin)
        {
            foreach (var item in parameters)
            {
                var parameter = new SqlParameter(item.Name, item.Type);
                if (item.Size != 0) parameter.Size = item.Size;
                if (item.IsOutput) parameter.Direction = ParameterDirection.Output;
                else
                {
                    var key = ParameterKey(item.Name);
                    var value = Value(payload, key) ?? (key == "plate" ? plate : key == "admin" ? admin : null);
                    if (value == null) throw new InvalidOperationException(command.CommandText + " 参数 " + item.Name + " 无法从操作字段映射，已停止执行");
                    parameter.Value = value;
                }
                command.Parameters.Add(parameter);
            }
        }

        private static List<ProcedureParameter> ProcedureParameters(SqlConnection connection, string procedure)
        {
            var result = new List<ProcedureParameter>();
            using (var command = connection.CreateCommand())
            {
                command.CommandText = ProcedureParametersSql;
                Add(command, "@name", SqlDbType.NVarChar, 300, "dbo." + procedure);
                using (var reader = command.ExecuteReader()) result = ReadProcedureParameters(reader);
            }
            if (result.Count == 0) throw new InvalidOperationException("找不到存储过程 " + procedure + " 的参数定义");
            return result;
        }

        private static List<ProcedureParameter> ProcedureParameters(SqlConnection connection, SqlTransaction transaction, string procedure)
        {
            var result = new List<ProcedureParameter>();
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = ProcedureParametersSql;
                Add(command, "@name", SqlDbType.NVarChar, 300, "dbo." + procedure);
                using (var reader = command.ExecuteReader()) result = ReadProcedureParameters(reader);
            }
            if (result.Count == 0) throw new InvalidOperationException("找不到存储过程 " + procedure + " 的参数定义");
            return result;
        }

        private static SqlDbType SqlType(string type)
        {
            SqlDbType result;
            if (String.Equals(type, "numeric", StringComparison.OrdinalIgnoreCase)) return SqlDbType.Decimal;
            if (Enum.TryParse<SqlDbType>(type, true, out result) && Enum.IsDefined(typeof(SqlDbType), result)) return result;
            throw new InvalidOperationException("下载存储过程使用了尚未支持的参数类型 " + type + "，已停止执行");
        }

        private static string ParameterKey(string name)
        {
            var value = NormalizeName(name); if (value.Contains("plate")) return value.Contains("y") || value.Contains("old") ? "oldPlate" : value.Contains("pak") || value.Contains("new") || value.Contains("n_p") ? "newPlate" : "plate";
            if (value == "carid") return "carId";
            if (value == "pid" || value == "issueid") return "issueId";
            if (value.Contains("effective") || value.Contains("release")) return "effective"; if (value.Contains("download")) return "download"; if (value.Contains("admin")) return "admin"; return value;
        }

        private static ParkingOwnerValues ReadOwner(SqlConnection connection, SqlTransaction transaction,
            ParkingOwnerSource source, Dictionary<string, ParkingColumn> columns, string ownerId, bool lockRow)
        {
            var selected = columns.Where(delegate(KeyValuePair<string, ParkingColumn> item) { return item.Value != null; }).ToList();
            var alternateRooms = source.Columns.Where(c => (NormalizeName(c.Name) == "owneradd" || NormalizeName(c.Name) == "ownername") &&
                columns["room"] != null && c != columns["room"]).ToList();
            if (selected.Count == 0) throw new InvalidOperationException("住户表没有可更新的资料列");
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                var fields = selected.Select(delegate(KeyValuePair<string, ParkingColumn> item)
                {
                    return QuoteColumn(item.Value.Name) + " AS " + QuoteColumn(item.Key);
                }).ToArray();
                command.CommandText = "SELECT TOP 2 " + String.Join(", ", fields.Concat(alternateRooms.Select(c => QuoteColumn(c.Name))).ToArray()) + " FROM " +
                    QuoteName(source.Schema, source.Table) + (lockRow ? " WITH (UPDLOCK, HOLDLOCK)" : "") +
                    " WHERE CONVERT(NVARCHAR(200), " + QuoteColumn(source.KeyColumn) + ") = @ownerId;";
                command.Parameters.Add("@ownerId", SqlDbType.NVarChar, 200).Value = ownerId.Trim();
                command.CommandTimeout = 15;
                using (var reader = command.ExecuteReader())
                {
                    if (!reader.Read()) throw new InvalidOperationException("旧停车系统中找不到住户 #" + ownerId);
                    var result = new ParkingOwnerValues();
                    foreach (var item in selected)
                    {
                        var value = reader[item.Key];
                        SetOwnerValue(result, item.Key, value == DBNull.Value ? null : Convert.ToString(value));
                    }
                    if (!IsLegacyRoom(result.room))
                    {
                        foreach (var column in alternateRooms)
                        {
                            var candidate = Clean(Convert.ToString(reader[column.Name]));
                            if (!IsLegacyRoom(candidate)) continue;
                            columns["room"] = column;
                            result.room = candidate;
                            break;
                        }
                    }
                    if (reader.Read()) throw new InvalidOperationException("住户编号 #" + ownerId + " 对应多条记录，已停止更新");
                    return result;
                }
            }
        }

        private static string ReadIssueNote(SqlConnection connection, SqlTransaction transaction, string ownerId,
            string plate, ParkingColumn noteColumn, bool lockRow)
        {
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = "SELECT TOP 2 " + QuoteColumn(noteColumn.Name) + " FROM [dbo].[Car_Issue]" +
                    (lockRow ? " WITH (UPDLOCK, HOLDLOCK)" : "") +
                    " WHERE CONVERT(NVARCHAR(200), [Owner_ID])=@ownerId AND CONVERT(NVARCHAR(100), [P_plate])=@plate;";
                command.Parameters.Add("@ownerId", SqlDbType.NVarChar, 200).Value = ownerId.Trim();
                command.Parameters.Add("@plate", SqlDbType.NVarChar, 100).Value = plate.Trim();
                command.CommandTimeout = 15;
                using (var reader = command.ExecuteReader())
                {
                    return ReadUniqueIssueNote(reader, plate);
                }
            }
        }

        internal static string ReadUniqueIssueNote(System.Data.IDataReader reader, string plate)
        {
            if (!reader.Read()) throw new InvalidOperationException("旧停车系统中找不到住户对应的车牌 " + plate);
            // SQL NULL 表示这辆车尚无备注，不表示车牌不存在。保留原始换行供并发比较。
            var note = reader.IsDBNull(0) ? null : Convert.ToString(reader.GetValue(0));
            if (reader.Read()) throw new InvalidOperationException("旧停车系统中该住户的车牌 " + plate + " 存在重复记录，已停止更新，请先核对旧库");
            return note;
        }

        private static void UpdateIssueNote(SqlConnection connection, SqlTransaction transaction, string ownerId,
            string plate, ParkingColumn noteColumn, string before, string after)
        {
            if (after != null && noteColumn.CharacterLimit > 0 && after.Length > noteColumn.CharacterLimit)
                throw new InvalidOperationException("备注最多 " + noteColumn.CharacterLimit + " 个字");
            using (var command = connection.CreateCommand())
            {
                command.Transaction = transaction;
                command.CommandText = "UPDATE [dbo].[Car_Issue] SET " + QuoteColumn(noteColumn.Name) + "=@note" +
                    " WHERE CONVERT(NVARCHAR(200), [Owner_ID])=@ownerId AND CONVERT(NVARCHAR(100), [P_plate])=@plate AND " +
                    "ISNULL(CONVERT(NVARCHAR(4000), " + QuoteColumn(noteColumn.Name) + "), N'')=@before;";
                command.Parameters.Add("@note", SqlDbType.NVarChar, Math.Max(1, noteColumn.CharacterLimit > 0 ? noteColumn.CharacterLimit : 4000)).Value =
                    after == null ? (object)DBNull.Value : after;
                command.Parameters.Add("@ownerId", SqlDbType.NVarChar, 200).Value = ownerId.Trim();
                command.Parameters.Add("@plate", SqlDbType.NVarChar, 100).Value = plate.Trim();
                command.Parameters.Add("@before", SqlDbType.NVarChar, 4000).Value = before ?? "";
                command.CommandTimeout = 15;
                if (command.ExecuteNonQuery() != 1) throw new InvalidOperationException("车辆备注已被其他操作修改，请重新查询后再保存");
            }
        }

        private static void AssertExpectedOwner(ParkingOwnerValues expected, ParkingOwnerValues current,
            Dictionary<string, ParkingColumn> columns)
        {
            foreach (var field in new[] { "name", "phone", "room", "note" })
            {
                if (columns[field] == null) continue;
                var expectedValue = CleanMultiline(GetOwnerValue(expected, field));
                var currentValue = CleanMultiline(GetOwnerValue(current, field));
                if (!String.Equals(expectedValue, currentValue, StringComparison.Ordinal))
                    throw new ParkingOwnerConflictException("旧系统的" + OwnerFieldLabel(field) +
                        "已被其他操作修改，请重新查询后再保存");
            }
        }

        private static void AssertOwnerWritten(ParkingOwnerValues desired, ParkingOwnerValues actual,
            Dictionary<string, ParkingColumn> columns)
        {
            foreach (var field in new[] { "name", "phone", "room", "note" })
            {
                if (columns[field] == null) continue;
                if (!String.Equals(CleanMultiline(GetOwnerValue(desired, field)),
                    CleanMultiline(GetOwnerValue(actual, field)), StringComparison.Ordinal))
                    throw new InvalidOperationException("旧系统的" + OwnerFieldLabel(field) + "写入后读回不一致，已回滚");
            }
        }

        private static bool OwnerMatches(ParkingOwnerValues desired, ParkingOwnerValues actual,
            Dictionary<string, ParkingColumn> columns)
        {
            foreach (var field in new[] { "name", "phone", "room", "note" })
            {
                if (columns[field] == null) return false;
                if (!String.Equals(CleanMultiline(GetOwnerValue(desired, field)),
                    CleanMultiline(GetOwnerValue(actual, field)), StringComparison.Ordinal)) return false;
            }
            return true;
        }

        private static bool OwnerMatchesWithIssueNote(ParkingOwnerValues desired, ParkingOwnerValues actual,
            Dictionary<string, ParkingColumn> columns, ParkingColumn issueNote)
        {
            return OwnerMatches(desired, actual, columns) ||
                (String.Equals(CleanMultiline(desired.name), CleanMultiline(actual.name), StringComparison.Ordinal) &&
                 String.Equals(CleanMultiline(desired.phone), CleanMultiline(actual.phone), StringComparison.Ordinal) &&
                 String.Equals(CleanMultiline(desired.room), CleanMultiline(actual.room), StringComparison.Ordinal) &&
                 String.Equals(CleanMultiline(desired.note), CleanMultiline(actual.note), StringComparison.Ordinal));
        }

        private static void AssertOwnerWrittenWithIssueNote(ParkingOwnerValues desired, ParkingOwnerValues actual,
            Dictionary<string, ParkingColumn> columns, ParkingColumn issueNote)
        {
            foreach (var field in new[] { "name", "phone", "room" })
            {
                if (columns[field] != null && !String.Equals(CleanMultiline(GetOwnerValue(desired, field)),
                    CleanMultiline(GetOwnerValue(actual, field)), StringComparison.Ordinal))
                    throw new InvalidOperationException("旧系统的" + OwnerFieldLabel(field) + "写入后读回不一致，已回滚");
            }
            if (!String.Equals(CleanMultiline(desired.note), CleanMultiline(actual.note), StringComparison.Ordinal))
                throw new InvalidOperationException("旧系统的备注写入后读回不一致，已回滚");
        }

        private static void AddOwnerAssignment(SqlCommand command, List<string> assignments, ParkingColumn column,
            string field, string before, string after)
        {
            if (column == null)
            {
                if (!String.Equals(CleanMultiline(before), CleanMultiline(after), StringComparison.Ordinal))
                    throw new InvalidOperationException("旧系统住户表未识别到" + OwnerFieldLabel(field) + "列，已停止更新");
                return;
            }
            if (String.Equals(CleanMultiline(before), CleanMultiline(after), StringComparison.Ordinal)) return;
            if (after == null && !column.Nullable)
                throw new InvalidOperationException(OwnerFieldLabel(field) + "不能清空");
            if (after != null && column.CharacterLimit > 0 && after.Length > column.CharacterLimit)
                throw new InvalidOperationException(OwnerFieldLabel(field) + "最多 " + column.CharacterLimit + " 个字，本次填写了 " + after.Length + " 个字");
            var parameter = "@value_" + field;
            assignments.Add(QuoteColumn(column.Name) + " = " + parameter);
            command.Parameters.Add(parameter, SqlDbType.NVarChar, Math.Max(1, Math.Min(4000,
                column.CharacterLimit > 0 ? column.CharacterLimit : Math.Max(1, after == null ? 1 : after.Length)))).Value =
                after == null ? (object)DBNull.Value : after;
        }

        private static ParkingColumn ResolveOwnerColumn(List<ParkingColumn> columns, string semantic, string hint)
        {
            if (!String.IsNullOrWhiteSpace(hint))
            {
                var hinted = columns.FirstOrDefault(delegate(ParkingColumn item)
                {
                    return String.Equals(item.Name, hint.Trim(), StringComparison.OrdinalIgnoreCase) &&
                        OwnerColumnScore(item.Name, semantic) > 0;
                });
                if (hinted != null) return hinted;
            }
            ParkingColumn best = null;
            var bestScore = 0;
            foreach (var item in columns)
            {
                var score = OwnerColumnScore(item.Name, semantic);
                if (score > bestScore || (score == bestScore && score > 0 && best != null &&
                    String.Compare(item.Name, best.Name, StringComparison.OrdinalIgnoreCase) < 0))
                {
                    best = item;
                    bestScore = score;
                }
            }
            return best;
        }

        internal static string ResolveOwnerColumnForTest(string semantic, string hint, params string[] names)
        {
            var columns = names.Select(delegate(string name)
            {
                return new ParkingColumn { Name = name, Searchable = true, Nullable = true, CharacterLimit = 400 };
            }).ToList();
            var result = ResolveOwnerColumn(columns, semantic, hint);
            return result == null ? null : result.Name;
        }

        private static int OwnerColumnScore(string column, string semantic)
        {
            var normalized = NormalizeName(column);
            string[] aliases;
            // P_Owner.owner_Name 是房号，不是姓名。姓名只接受明确的人名列，避免把
            // 228-31-702 之类房号显示或回写为住户姓名。
            if (semantic == "room" && normalized == "owneradd") return 95;
            if (semantic == "name") aliases = new[] { "username", "customername", "personname", "residentname", "pname", "姓名", "业主姓名", "住户姓名" };
            else if (semantic == "phone") aliases = new[] { "mobilephone", "mobile", "telephone", "phone", "tel", "ptel", "手机", "电话", "联系电话" };
            else if (semantic == "room") aliases = new[] { "ownername", "roomnumber", "roomno", "houseno", "house", "address", "addr", "room", "proom", "房号", "地址", "住址" };
            else aliases = new[] { "remarks", "remark", "note", "memo", "comment", "pnote", "备注" };
            var best = 0;
            foreach (var alias in aliases)
            {
                if (normalized == alias) best = Math.Max(best, 100);
                else if (normalized.EndsWith(alias, StringComparison.Ordinal)) best = Math.Max(best, 80);
                else if (normalized.Contains(alias)) best = Math.Max(best, 40);
            }
            return best;
        }

        private static string AppendPmsSource(string note)
        {
            const string marker = "操作来源：PMS系统";
            if (note != null && note.IndexOf(marker, StringComparison.OrdinalIgnoreCase) >= 0) return note;
            return String.IsNullOrWhiteSpace(note) ? marker : note.TrimEnd() + Environment.NewLine + marker;
        }

        internal static string AppendPmsSourceForTest(string note)
        {
            return AppendPmsSource(note);
        }

        private static string Clean(string value)
        {
            return String.IsNullOrWhiteSpace(value) ? null : value.Trim();
        }

        private static string CleanMultiline(string value)
        {
            return String.IsNullOrWhiteSpace(value) ? null : value.Replace("\r\n", "\n").Replace("\r", "\n").Trim();
        }

        private static string GetOwnerValue(ParkingOwnerValues value, string field)
        {
            if (field == "name") return value.name;
            if (field == "phone") return value.phone;
            if (field == "room") return value.room;
            return value.note;
        }

        private static void SetOwnerValue(ParkingOwnerValues value, string field, string text)
        {
            text = CleanMultiline(text);
            if (field == "name") value.name = text;
            else if (field == "phone") value.phone = text;
            else if (field == "room") value.room = text;
            else value.note = text;
        }

        private static string OwnerFieldLabel(string field)
        {
            if (field == "name") return "姓名";
            if (field == "phone") return "电话";
            if (field == "room") return "房号";
            return "备注";
        }

        private static void Validate(AgentConfig config, string password, string database)
        {
            if (String.IsNullOrWhiteSpace(config.ParkingSqlServer) ||
                String.IsNullOrWhiteSpace(database) ||
                String.IsNullOrWhiteSpace(config.ParkingUser))
                throw new InvalidOperationException("停车数据库配置缺少服务器、数据库或用户");
            if (String.IsNullOrWhiteSpace(password))
                throw new InvalidOperationException("停车数据库密码为空");
        }

        private static string ConnectionString(AgentConfig config, string password, string database)
        {
            return new SqlConnectionStringBuilder
            {
                DataSource = config.ParkingSqlServer,
                InitialCatalog = database,
                UserID = config.ParkingUser,
                Password = password,
                ConnectTimeout = 5,
                Encrypt = false,
                TrustServerCertificate = true,
                ApplicationName = "PMS Parking Gateway"
            }.ConnectionString;
        }

        private sealed class ParkingColumn
        {
            public string Name { get; set; }
            public bool Searchable { get; set; }
            public bool Nullable { get; set; }
            public int CharacterLimit { get; set; }
        }

        private sealed class ParkingOwnerSource
        {
            public string Schema { get; set; }
            public string Table { get; set; }
            public string KeyColumn { get; set; }
            public List<ParkingColumn> Columns { get; set; }
        }

        private static ParkingOwnerSource FindOwnerSource(SqlConnection connection)
        {
            var foreignKeySource = FindOwnerSourceFromForeignKey(connection);
            if (foreignKeySource != null) return foreignKeySource;

            var candidates = new List<ParkingOwnerCandidate>();
            using (var command = connection.CreateCommand())
            {
                command.CommandText = @"
SELECT s.[name], t.[name], c.[name]
FROM sys.tables t
JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.columns c ON c.object_id = t.object_id
WHERE t.object_id <> OBJECT_ID(N'[dbo].[Car_Issue]')
  AND LOWER(REPLACE(REPLACE(c.[name], '_', ''), '-', '')) IN
      ('ownerid', 'userid', 'customerid', 'personid', 'id')
ORDER BY s.[name], t.[name], c.column_id;";
                command.CommandTimeout = 10;
                using (var reader = command.ExecuteReader())
                {
                    while (reader.Read())
                    {
                        candidates.Add(new ParkingOwnerCandidate
                        {
                            Schema = reader.GetString(0),
                            Table = reader.GetString(1),
                            KeyColumn = reader.GetString(2)
                        });
                    }
                }
            }

            ParkingOwnerSource best = null;
            var bestScore = Int32.MinValue;
            foreach (var candidate in candidates)
            {
                var columns = LoadColumns(connection, candidate.Schema, candidate.Table);
                var score = OwnerCandidateScore(candidate, columns);
                if (score < 3 || score <= bestScore || !HasOwnerOverlap(connection, candidate)) continue;
                bestScore = score;
                best = new ParkingOwnerSource
                {
                    Schema = candidate.Schema,
                    Table = candidate.Table,
                    KeyColumn = candidate.KeyColumn,
                    Columns = columns
                };
            }
            return best;
        }

        private sealed class ParkingOwnerCandidate
        {
            public string Schema { get; set; }
            public string Table { get; set; }
            public string KeyColumn { get; set; }
        }

        private static ParkingOwnerSource FindOwnerSourceFromForeignKey(SqlConnection connection)
        {
            var candidates = new List<ParkingOwnerCandidate>();
            ParkingOwnerSource best = null;
            var bestScore = Int32.MinValue;
            using (var command = connection.CreateCommand())
            {
                command.CommandText = @"
SELECT rs.[name], rt.[name], rc.[name]
FROM sys.foreign_key_columns fkc
JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
JOIN sys.tables rt ON rt.object_id = fkc.referenced_object_id
JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
WHERE fkc.parent_object_id = OBJECT_ID(N'[dbo].[Car_Issue]')
  AND LOWER(REPLACE(REPLACE(pc.[name], '_', ''), '-', '')) = 'ownerid'
ORDER BY rs.[name], rt.[name], rc.column_id;";
                command.CommandTimeout = 10;
                using (var reader = command.ExecuteReader())
                {
                    while (reader.Read())
                    {
                        candidates.Add(new ParkingOwnerCandidate
                        {
                            Schema = reader.GetString(0),
                            Table = reader.GetString(1),
                            KeyColumn = reader.GetString(2)
                        });
                    }
                }
            }
            foreach (var candidate in candidates)
            {
                var columns = LoadColumns(connection, candidate.Schema, candidate.Table);
                // 一个数据库可能给 Car_Issue.Owner_ID 建了多个外键；不能再用 TOP 1
                // 随机选表。P_note 在 Car_Issue，本处只按 P_Owner/UserID 及住户字段选表。
                var score = OwnerCandidateScore(candidate, columns);
                if (!HasOwnerOverlap(connection, candidate) || score <= bestScore) continue;
                bestScore = score;
                best = new ParkingOwnerSource
                {
                    Schema = candidate.Schema,
                    Table = candidate.Table,
                    KeyColumn = candidate.KeyColumn,
                    Columns = columns
                };
            }
            return best;
        }

        private static int OwnerCandidateScore(ParkingOwnerCandidate candidate, List<ParkingColumn> columns)
        {
            var table = NormalizeName(candidate.Table);
            var key = NormalizeName(candidate.KeyColumn);
            var score = table.Contains("owner") || table.Contains("user") || table.Contains("customer") ||
                table.Contains("person") || table.Contains("业主") || table.Contains("住户") ? 4 : 0;
            if (table == "powner") score += 100;
            if (key == "ownerid") score += 4;
            if (key == "userid") score += 40;
            foreach (var column in columns)
            {
                var name = NormalizeName(column.Name);
                if (name == "ownername") score += 20;
                else if (name.Contains("name") || name.Contains("姓名") || name.Contains("业主")) score += 2;
                if (name.Contains("phone") || name.Contains("mobile") || name.Contains("tel") || name.Contains("电话") || name.Contains("手机")) score += 2;
                if (name.Contains("room") || name.Contains("house") || name.Contains("address") || name.Contains("房号") || name.Contains("地址")) score += 2;
                if (name.Contains("note") || name.Contains("remark") || name.Contains("备注")) score += 1;
            }
            return score;
        }

        private static bool HasOwnerOverlap(SqlConnection connection, ParkingOwnerCandidate candidate)
        {
            using (var command = connection.CreateCommand())
            {
                command.CommandText = "SELECT TOP 1 1 FROM [dbo].[Car_Issue] c WITH (NOLOCK) INNER JOIN " +
                    QuoteName(candidate.Schema, candidate.Table) + " o WITH (NOLOCK) ON " +
                    "CONVERT(NVARCHAR(200), c.[Owner_ID]) = CONVERT(NVARCHAR(200), o." + QuoteColumn(candidate.KeyColumn) + ") " +
                    "WHERE c.[Owner_ID] IS NOT NULL;";
                command.CommandTimeout = 5;
                return command.ExecuteScalar() != null;
            }
        }

        private static string NormalizeName(string value)
        {
            return (value ?? "").ToLowerInvariant().Replace("@", "").Replace("_", "").Replace("-", "").Replace(" ", "");
        }

        private static List<ParkingColumn> LoadColumns(SqlConnection connection, string schema, string table)
        {
            var columns = new List<ParkingColumn>();
            using (var command = connection.CreateCommand())
            {
                command.CommandText = @"
SELECT c.[name], t.[name], c.max_length, c.is_nullable
FROM sys.columns c
JOIN sys.types t ON c.user_type_id = t.user_type_id
WHERE c.object_id = OBJECT_ID(@qualified)
ORDER BY c.column_id;";
                command.Parameters.Add("@qualified", SqlDbType.NVarChar, 300).Value = QuoteName(schema, table);
                command.CommandTimeout = 10;
                using (var reader = command.ExecuteReader())
                {
                    while (reader.Read())
                    {
                        var type = reader.GetString(1).ToLowerInvariant();
                        columns.Add(new ParkingColumn
                        {
                            Name = reader.GetString(0),
                            Searchable = type == "varchar" || type == "nvarchar" || type == "char" ||
                                type == "nchar" || type == "text" || type == "ntext",
                            Nullable = reader.GetBoolean(3),
                            CharacterLimit = CharacterLimit(type, reader.GetInt16(2))
                        });
                    }
                }
            }
            return columns;
        }

        private static int CharacterLimit(string type, short maxLength)
        {
            if (maxLength < 0) return 4000;
            if (type == "nvarchar" || type == "nchar") return maxLength / 2;
            if (type == "varchar" || type == "char") return maxLength;
            return 0;
        }

        private enum ParkingSearchKind
        {
            House,
            Plate,
            PlateTail,
            PlatePhone,
            Phone,
            Resident
        }

        private sealed class ParkingSearchPlan
        {
            public ParkingSearchKind Kind { get; set; }
            public List<string> Patterns { get; set; }
            public string HouseLane { get; set; }
            public int Building, Room;
            public string ExactPlate { get; set; }
        }

        private sealed class ParkingSearchColumn
        {
            public string Alias { get; set; }
            public ParkingColumn Column { get; set; }
        }

        private sealed class ParkingHistoryColumns
        {
            public string IssueId { get; set; }
            public string NewPlate { get; set; }
            public string OldPlate { get; set; }
            public string Operator { get; set; }
            public string RowId { get; set; }
            public string OccurredAt { get; set; }
        }

        private static ParkingSearchPlan BuildSearchPlan(string input)
        {
            var term = String.IsNullOrWhiteSpace(input) ? "" : input.Trim();
            var address = Regex.Replace(term, @"\s+", "")
                .Replace("弄", "/").Replace("幢", "/").Replace("栋", "/").Replace("号", "/")
                .Replace("室", "").Replace('\\', '/');
            var fullHouse = Regex.Match(address, @"^(198|228)[/-](\d{1,2})[/-](\d{2,4})(?:[/-]\d+)?$");
            var shortHouse = fullHouse.Success
                ? Match.Empty
                : Regex.Match(address, @"^(\d{1,2})[/-](\d{2,4})(?:[/-]\d{1,2})?$");
            if (fullHouse.Success || shortHouse.Success)
            {
                var lane = fullHouse.Success ? fullHouse.Groups[1].Value : null;
                var buildingValue = fullHouse.Success ? fullHouse.Groups[2].Value : shortHouse.Groups[1].Value;
                var roomValue = fullHouse.Success ? fullHouse.Groups[3].Value : shortHouse.Groups[2].Value;
                // SQL 只按室号数字筛选候选。先核对完整地址，再限制返回条数，避免同尾号挤掉目标车辆。
                var room = Int32.Parse(roomValue);
                var patterns = new List<string> { "%" + room.ToString(CultureInfo.InvariantCulture) + "%" };
                return new ParkingSearchPlan { Kind = ParkingSearchKind.House, Patterns = patterns, HouseLane = lane, Building = Int32.Parse(buildingValue), Room = room };
            }

            var compact = Regex.Replace(term, @"\s+", "").ToUpperInvariant();
            if (Regex.IsMatch(compact, @"^[\u4e00-\u9fff][A-Z][A-Z0-9挂学警港澳]{5,6}$"))
                return new ParkingSearchPlan { Kind = ParkingSearchKind.Plate, ExactPlate = compact, Patterns = new List<string> { "%" + EscapeLike(compact) + "%" } };

            var digits = Regex.Replace(term, @"[\s-]", "");
            // 纯数字 4~11 位：既可能是车牌尾号也可能是电话 —— 一个入口同时在车牌列和电话列里模糊匹配。
            if (Regex.IsMatch(digits, @"^\d{4,11}$"))
                return SinglePattern(ParkingSearchKind.PlatePhone, "%" + EscapeLike(digits) + "%");
            // 含字母的 4~7 位短串只可能是车牌尾号（电话是纯数字）。
            if (Regex.IsMatch(compact, @"^[A-Z0-9]{4,7}$"))
                return SinglePattern(ParkingSearchKind.PlateTail, "%" + EscapeLike(compact));
            if (Regex.IsMatch(term, @"^[\u4e00-\u9fff·]{2,20}$"))
                return SinglePattern(ParkingSearchKind.Resident, "%" + EscapeLike(term) + "%");
            if (Regex.IsMatch(digits, @"^\d{1,3}$"))
                throw new InvalidOperationException("数字太少：车牌尾号或电话请至少输入 4 位，房号请输入“楼栋/室”如 6/502");
            throw new InvalidOperationException("无法识别查询内容：请输入房号（如 6/502）、住户姓名、车牌尾号或电话（4 位以上）、完整车牌");
        }

        private static ParkingSearchPlan SinglePattern(ParkingSearchKind kind, string pattern)
        {
            return new ParkingSearchPlan { Kind = kind, Patterns = new List<string> { pattern } };
        }

        private static bool MatchesHouse(ParkingSearchPlan plan, string raw)
        {
            var text = Regex.Replace(raw ?? "", @"\s+", "");
            text = Regex.Replace(text, @"^[。.]*(?:已隐藏)?[。.]*|[\u3400-\u9fff]+$", "");
            text = Regex.Replace(text, @"[弄幢栋号\\-]", "/");
            var m = Regex.Match(text, @"^(?:(198|228)/)?(\d{1,2})/(\d{2,4})(?:/(?(1)\d+|\d{1,2}))?$");
            return m.Success && (!m.Groups[1].Success || plan.HouseLane == null || m.Groups[1].Value == plan.HouseLane)
                && Int32.Parse(m.Groups[2].Value) == plan.Building && Int32.Parse(m.Groups[3].Value) == plan.Room;
        }

        internal static bool MatchesHouseForTest(string term, string raw)
        {
            return MatchesHouse(BuildSearchPlan(term), raw);
        }

        private static bool SearchAppliesToDatabase(
            ParkingSearchPlan plan,
            string database,
            string phase1Database,
            string phase2Database)
        {
            if (plan.Kind != ParkingSearchKind.House || String.IsNullOrWhiteSpace(plan.HouseLane)) return true;
            if (plan.HouseLane == "198")
                return String.Equals(database, phase1Database, StringComparison.OrdinalIgnoreCase);
            if (plan.HouseLane == "228")
                return String.Equals(database, phase2Database, StringComparison.OrdinalIgnoreCase);
            return false;
        }

        private static List<ParkingSearchColumn> SearchColumns(ParkingSearchKind kind, List<ParkingColumn> vehicle, List<ParkingColumn> owner)
        {
            var result = new List<ParkingSearchColumn>();
            if (kind == ParkingSearchKind.Plate || kind == ParkingSearchKind.PlateTail)
            {
                foreach (var column in vehicle.Where(delegate(ParkingColumn item) { return IsPlateColumn(item.Name); }))
                    result.Add(new ParkingSearchColumn { Alias = "c", Column = column });
            }
            else if (kind == ParkingSearchKind.PlatePhone)
            {
                // 4 位以上纯数字：同时查车牌列和电话列，命中任一即返回。
                foreach (var column in vehicle.Where(delegate(ParkingColumn item) { return IsPlateColumn(item.Name); }))
                    result.Add(new ParkingSearchColumn { Alias = "c", Column = column });
                foreach (var column in owner.Where(delegate(ParkingColumn item) { return OwnerColumnScore(item.Name, "phone") > 0; }))
                    result.Add(new ParkingSearchColumn { Alias = "o", Column = column });
            }
            else if (kind == ParkingSearchKind.Phone)
            {
                foreach (var column in owner.Where(delegate(ParkingColumn item) { return OwnerColumnScore(item.Name, "phone") > 0; }))
                    result.Add(new ParkingSearchColumn { Alias = "o", Column = column });
            }
            else if (kind == ParkingSearchKind.House)
            {
                // 旧库把“198-6-402”放在 P_Owner.owner_Name，因此按房号语义选择住户列。
                foreach (var column in owner.Where(delegate(ParkingColumn item)
                {
                    return OwnerColumnScore(item.Name, "room") > 0 || OwnerColumnScore(item.Name, "name") > 0;
                })) result.Add(new ParkingSearchColumn { Alias = "o", Column = column });
            }
            else
            {
                foreach (var column in owner.Where(delegate(ParkingColumn item)
                {
                    return OwnerColumnScore(item.Name, "name") > 0 || OwnerColumnScore(item.Name, "room") > 0;
                })) result.Add(new ParkingSearchColumn { Alias = "o", Column = column });
            }
            return result;
        }

        private static bool IsPlateColumn(string name)
        {
            var normalized = NormalizeName(name);
            return normalized == "pplate" || normalized == "plate" || normalized.Contains("plateno") ||
                normalized.Contains("carno") || normalized.Contains("carnumber") || normalized.Contains("license");
        }

        private static string SearchKindLabel(ParkingSearchKind kind)
        {
            if (kind == ParkingSearchKind.House) return "房号";
            if (kind == ParkingSearchKind.Phone) return "电话";
            if (kind == ParkingSearchKind.PlatePhone) return "车牌尾号或电话";
            if (kind == ParkingSearchKind.Resident) return "住户姓名";
            return "车牌";
        }

        private static void AttachPlateChangeTimes(SqlConnection connection, List<ParkingSearchRow> rows, bool includeHistory)
        {
            if (!ObjectExists(connection, "Up_Issue", "U") || rows.Count == 0) return;
            var columns = LoadHistoryColumns(connection);
            if (columns == null || columns.OldPlate == null) return;
            var oldPlate = QuoteColumn(columns.OldPlate);
            var newPlate = QuoteColumn(columns.NewPlate);
            var plateChanged = " AND " + oldPlate + " IS NOT NULL AND " + oldPlate + " <> " + newPlate;
            foreach (var row in rows)
            {
                object issueValue;
                object plateValue;
                if (!TryField(row.fields, new[] { "p_id", "pid", "issueid" }, out issueValue) ||
                    !TryField(row.fields, new[] { "p_plate", "pplate", "plate" }, out plateValue)) continue;
                if (includeHistory)
                {
                    using (var history = connection.CreateCommand())
                    {
                        var time = QuoteColumn(columns.OccurredAt);
                        var actor = columns.Operator == null ? "NULL" : QuoteColumn(columns.Operator);
                        history.CommandText = "SELECT TOP 100 " + oldPlate + ", " + newPlate + ", " + time + ", " + actor +
                            " FROM [dbo].[Up_Issue] WHERE CONVERT(NVARCHAR(100), " + QuoteColumn(columns.IssueId) +
                            ") = @issueId AND " + time + " IS NOT NULL AND " + newPlate + " IS NOT NULL" + plateChanged + " ORDER BY " + time + " DESC" +
                            (columns.RowId == null ? "" : ", " + QuoteColumn(columns.RowId) + " DESC");
                        history.Parameters.Add("@issueId", SqlDbType.NVarChar, 100).Value = Convert.ToString(issueValue, CultureInfo.InvariantCulture);
                        history.CommandTimeout = 5;
                        var events = new List<object>();
                        using (var reader = history.ExecuteReader())
                        {
                            while (reader.Read())
                            {
                                var after = Convert.ToString(reader[1], CultureInfo.InvariantCulture).Trim();
                                var before = Convert.ToString(reader[0], CultureInfo.InvariantCulture).Trim();
                                if (after.Length == 0 || after == before || after.Length > 32 || before.Length > 32) continue;
                                var stamp = DateTime.SpecifyKind(reader.GetDateTime(2), DateTimeKind.Unspecified);
                                var operatorName = Convert.ToString(reader[3], CultureInfo.InvariantCulture).Trim();
                                events.Add(new { before, after, operatorName = operatorName.Substring(0, Math.Min(64, operatorName.Length)), at = new DateTimeOffset(stamp, TimeSpan.FromHours(8)).ToString("o") });
                            }
                        }
                        row.fields["PmsMeta__PlateHistory"] = new System.Web.Script.Serialization.JavaScriptSerializer().Serialize(events);
                    }
                }
                using (var command = connection.CreateCommand())
                {
                    command.CommandText = "SELECT TOP 1 " + QuoteColumn(columns.OccurredAt) + " FROM [dbo].[Up_Issue] WITH (NOLOCK) " +
                        "WHERE CONVERT(NVARCHAR(100), " + QuoteColumn(columns.IssueId) + ") = @issueId " +
                        "AND CONVERT(NVARCHAR(100), " + newPlate + ") = @plate" + plateChanged +
                        " ORDER BY " + QuoteColumn(columns.OccurredAt) + " DESC" +
                        (String.IsNullOrWhiteSpace(columns.RowId) ? "" : ", " + QuoteColumn(columns.RowId) + " DESC") + ";";
                    command.Parameters.Add("@issueId", SqlDbType.NVarChar, 100).Value = Convert.ToString(issueValue, CultureInfo.InvariantCulture);
                    command.Parameters.Add("@plate", SqlDbType.NVarChar, 100).Value = Convert.ToString(plateValue, CultureInfo.InvariantCulture);
                    command.CommandTimeout = 5;
                    var value = command.ExecuteScalar();
                    if (value == null || value == DBNull.Value) continue;
                    DateTime occurredAt;
                    if (!DateTime.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), CultureInfo.InvariantCulture, DateTimeStyles.None, out occurredAt)) continue;
                    row.fields["PmsMeta__PlateChangedAt"] = new DateTimeOffset(DateTime.SpecifyKind(occurredAt, DateTimeKind.Unspecified), TimeSpan.FromHours(8)).ToString("o", CultureInfo.InvariantCulture);
                }
            }
        }

        private static void AttachRenewalHistory(SqlConnection connection, List<ParkingSearchRow> rows)
        {
            foreach (var row in rows)
            {
                object issueValue;
                int issueId;
                if (!TryField(row.fields, new[] { "p_id" }, out issueValue) ||
                    !Int32.TryParse(Convert.ToString(issueValue, CultureInfo.InvariantCulture), out issueId) || issueId <= 0) continue;
                try
                {
                    using (var command = connection.CreateCommand())
                    {
                        // Issue_ID remains the same after a plate change. The receipt carries the plate at payment time.
                        command.CommandText = @"SELECT TOP (100) ID, P_plate, P_Time, P_Admin, P_money
FROM dbo.P_moneyKeep
WHERE Issue_ID = @issueId AND [type] = 5 AND P_Time IS NOT NULL
ORDER BY P_Time DESC, ID DESC;";
                        Add(command, "@issueId", SqlDbType.Int, 0, issueId);
                        command.CommandTimeout = 3;
                        using (var reader = command.ExecuteReader())
                            row.fields["PmsMeta__RenewalHistory"] = ReadRenewalHistory(reader);
                    }
                }
                catch (SqlException)
                {
                    // A ledger read failure must leave the vehicle and plate history available.
                    row.fields["PmsMeta__RenewalHistoryUnavailable"] = true;
                }
            }
        }

        internal static string ReadRenewalHistory(System.Data.IDataReader reader)
        {
            var events = new List<object>();
            while (reader.Read())
            {
                var plate = Convert.ToString(reader[1], CultureInfo.InvariantCulture).Trim();
                var stamp = DateTime.SpecifyKind(reader.GetDateTime(2), DateTimeKind.Unspecified);
                var operatorName = Convert.ToString(reader[3], CultureInfo.InvariantCulture).Trim();
                var amount = reader.IsDBNull(4) ? (double?)null : Convert.ToDouble(reader[4], CultureInfo.InvariantCulture);
                events.Add(new {
                    id = Convert.ToString(reader[0], CultureInfo.InvariantCulture),
                    plate = plate.Substring(0, Math.Min(32, plate.Length)),
                    at = new DateTimeOffset(stamp, TimeSpan.FromHours(8)).ToString("o", CultureInfo.InvariantCulture),
                    operatorName = operatorName.Substring(0, Math.Min(64, operatorName.Length)),
                    amount
                });
            }
            return new System.Web.Script.Serialization.JavaScriptSerializer().Serialize(events);
        }

        private static ParkingHistoryColumns LoadHistoryColumns(SqlConnection connection)
        {
            var columns = new List<KeyValuePair<string, string>>();
            using (var command = connection.CreateCommand())
            {
                command.CommandText = @"
SELECT c.[name], t.[name]
FROM sys.columns c
JOIN sys.types t ON c.user_type_id = t.user_type_id
WHERE c.object_id = OBJECT_ID(N'[dbo].[Up_Issue]')
ORDER BY c.column_id;";
                command.CommandTimeout = 5;
                using (var reader = command.ExecuteReader())
                    while (reader.Read()) columns.Add(new KeyValuePair<string, string>(reader.GetString(0), reader.GetString(1).ToLowerInvariant()));
            }
            var issue = FindNamedColumn(columns, new[] { "issueid", "issue_id" });
            var newPlate = FindNamedColumn(columns, new[] { "n_p_plate", "npplate", "newplate", "new_plate" });
            var rowId = FindNamedColumn(columns, new[] { "p_id", "pid", "id" });
            var occurred = columns
                .Where(delegate(KeyValuePair<string, string> item)
                {
                    return (item.Value == "datetime" || item.Value == "datetime2" || item.Value == "smalldatetime" || item.Value == "date") &&
                        HistoryTimeColumnScore(item.Key) >= 80;
                })
                .OrderByDescending(delegate(KeyValuePair<string, string> item) { return HistoryTimeColumnScore(item.Key); })
                .Select(delegate(KeyValuePair<string, string> item) { return item.Key; })
                .FirstOrDefault();
            return String.IsNullOrWhiteSpace(issue) || String.IsNullOrWhiteSpace(newPlate) || String.IsNullOrWhiteSpace(occurred)
                ? null : new ParkingHistoryColumns { IssueId = issue, NewPlate = newPlate, OldPlate = FindNamedColumn(columns, new[] { "y_P_plate", "o_p_plate", "oldplate", "old_plate" }), Operator = FindNamedColumn(columns, new[] { "Up_admin" }), RowId = rowId, OccurredAt = occurred };
        }

        private static string FindNamedColumn(IEnumerable<KeyValuePair<string, string>> columns, IEnumerable<string> aliases)
        {
            var normalized = new HashSet<string>(aliases.Select(NormalizeName), StringComparer.OrdinalIgnoreCase);
            var match = columns.FirstOrDefault(delegate(KeyValuePair<string, string> item) { return normalized.Contains(NormalizeName(item.Key)); });
            return match.Key;
        }

        private static int HistoryTimeColumnScore(string name)
        {
            var normalized = NormalizeName(name);
            if (normalized.Contains("uptime") || normalized.Contains("updatetime") || normalized.Contains("changetime")) return 100;
            if (normalized.Contains("update") || normalized.Contains("change") || normalized.StartsWith("up")) return 80;
            if (normalized.Contains("time") || normalized.Contains("date")) return 40;
            return 0;
        }

        private static bool TryField(Dictionary<string, object> fields, IEnumerable<string> aliases, out object value)
        {
            var normalized = new HashSet<string>(aliases.Select(NormalizeName), StringComparer.OrdinalIgnoreCase);
            foreach (var entry in fields)
            {
                if (!normalized.Contains(NormalizeName(entry.Key))) continue;
                value = entry.Value;
                return true;
            }
            value = null;
            return false;
        }

        internal static string SearchKindForTest(string term)
        {
            return BuildSearchPlan(term).Kind.ToString();
        }

        internal static List<string> SearchPatternsForTest(string term)
        {
            return BuildSearchPlan(term).Patterns;
        }

        internal static bool SearchAppliesToDatabaseForTest(string term, string database, string phase1Database, string phase2Database)
        {
            return SearchAppliesToDatabase(BuildSearchPlan(term), database, phase1Database, phase2Database);
        }

        private static List<string> SearchVariants(string term)
        {
            var result = new List<string>();
            AddVariant(result, term);
            AddVariant(result, term.Replace('/', '-'));
            AddVariant(result, term.Replace('-', '/'));
            AddVariant(result, term.Replace(" ", ""));
            return result;
        }

        internal static List<string> SearchVariantsForTest(string term)
        {
            return SearchVariants(term);
        }

        private static void AddVariant(List<string> values, string value)
        {
            if (!String.IsNullOrWhiteSpace(value) && !values.Contains(value)) values.Add(value);
        }

        private static string EscapeLike(string value)
        {
            return value.Replace("~", "~~").Replace("%", "~%").Replace("_", "~_").Replace("[", "~[");
        }

        internal static string EscapeLikeForTest(string value)
        {
            return EscapeLike(value);
        }

        private static object SafeValue(object value)
        {
            if (value == null || value == DBNull.Value || value is byte[]) return null;
            if (value is DateTime) return ((DateTime)value).ToString("yyyy-MM-dd HH:mm:ss");
            if (value is Guid) return value.ToString();
            var text = value as string;
            if (text == null) return value;
            text = text.Trim();
            return text.Length <= 500 ? text : text.Substring(0, 500);
        }

        private static string QuoteColumn(string value)
        {
            return "[" + value.Replace("]", "]]" ) + "]";
        }

        private static long CountIfPresent(SqlConnection connection, string table)
        {
            if (!ObjectExists(connection, table, "U")) return -1;
            using (var command = connection.CreateCommand())
            {
                command.CommandText = "SELECT COUNT_BIG(1) FROM " + QuoteName(table) + ";";
                command.CommandTimeout = 10;
                return Convert.ToInt64(command.ExecuteScalar());
            }
        }

        private static bool ObjectExists(SqlConnection connection, string name, string type)
        {
            using (var command = connection.CreateCommand())
            {
                command.CommandText = @"
SELECT CASE WHEN EXISTS (
  SELECT 1 FROM sys.objects
  WHERE [name] = @name AND [type] = @type
) THEN 1 ELSE 0 END;";
                command.Parameters.Add("@name", SqlDbType.NVarChar, 128).Value = name;
                command.Parameters.Add("@type", SqlDbType.Char, 2).Value = type;
                return Convert.ToInt32(command.ExecuteScalar()) == 1;
            }
        }

        private static string QuoteName(string value)
        {
            return "[dbo].[" + value.Replace("]", "]]" ) + "]";
        }

        private static string QuoteName(string schema, string table)
        {
            return "[" + schema.Replace("]", "]]" ) + "].[" + table.Replace("]", "]]" ) + "]";
        }
    }
}
