using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;

namespace Pms.AccessCardAgent
{
    internal sealed class AgentActivity
    {
        public DateTimeOffset OccurredAt { get; set; }
        public string Operation { get; set; }
        public string Target { get; set; }
        public bool Success { get; set; }
        public string Message { get; set; }
    }

    internal sealed partial class AgentLoop
    {
        private readonly AgentConfig _config;
        private readonly AgentApiClient _api;
        private readonly Func<string, string> _secretProvider;
        private readonly Action<bool, string> _connectionState;
        private readonly Action<AgentActivity> _activity;
        private readonly Func<bool> _parkingWriteProbe;
        private readonly Action<Dictionary<string, bool>> _parkingHeartbeat;
        private readonly Action<WaitHandle> _parkingWork;
        private DateTime _nextCardIndex = DateTime.MinValue;
        private int _indexBusy;
        private bool _accessCardQuery;
        private volatile bool _accessQueryProbeRunning;
        private DateTime _nextAccessCardQueryProbeAt = DateTime.MinValue;

        public AgentLoop(AgentConfig config, AgentApiClient api) : this(config, api, null, null, null)
        {
        }

        public AgentLoop(AgentConfig config, AgentApiClient api, Func<string, string> secretProvider, Action<bool, string> connectionState)
            : this(config, api, secretProvider, connectionState, null)
        {
        }

        public AgentLoop(AgentConfig config, AgentApiClient api, Func<string, string> secretProvider, Action<bool, string> connectionState, Action<AgentActivity> activity)
            : this(config, api, secretProvider, connectionState, activity, null, null, null)
        {
        }

        // Injectable parking-only delegates keep scheduling regressions entirely offline.
        internal AgentLoop(AgentConfig config, AgentApiClient api, Func<string, string> secretProvider,
            Action<bool, string> connectionState, Action<AgentActivity> activity, Func<bool> parkingWriteProbe,
            Action<Dictionary<string, bool>> parkingHeartbeat, Action<WaitHandle> parkingWork)
        {
            _config = config;
            _api = api;
            _secretProvider = secretProvider;
            _connectionState = connectionState;
            _activity = activity;
            _parkingWriteProbe = parkingWriteProbe ?? delegate { return ParkingDatabase.CanWriteBoth(_config, LoadSecret("parking-db-password.dat")); };
            _parkingHeartbeat = parkingHeartbeat ?? (api == null ? null : new Action<Dictionary<string, bool>>(api.CreateHeartbeatClient().Heartbeat));
            _parkingWork = parkingWork;
        }

        public void Run()
        {
            Run(null);
        }

        public void Run(WaitHandle stopSignal)
        {
            Console.WriteLine("PMS 数据同步助手已启动：" + _config.Name + " / " + _config.Kind);
            if (_config.Kind == "parking_gateway")
            {
                RunParking(stopSignal);
                return;
            }
            while (stopSignal == null || !stopSignal.WaitOne(0))
            {
                try
                {
                    var hasReader = _config.Kind != "issuer" || CardReader.HasAcr122();
                    var accessRead = false;
                    var accessWrite = false;
                    var controllerUpload = false;
                    var legacyRead = false;
                    var legacyWrite = false;
                    var accessCardQuery = false;
                    if (_config.Kind == "access_gateway")
                    {
                        // 保持现场 2.5.50 已发布语义：accessDbRead/accessDbWrite/controllerUpload 按代理类型上报。
                        // 收银台发卡、下发控制器依赖 accessDbWrite/controllerUpload，不能因探测结果改变。
                        // 本轮只新增只读查询能力 accessCardQuery，且按其真实查询结果上报。
                        accessRead = true;
                        accessWrite = true;
                        controllerUpload = AccessControllerUploader.CanUpload(_config);
                        accessCardQuery = AccessCardQueryCapability();
                    }
                    if (_config.Kind == "legacy_sync")
                    {
                        // 保持现场 2.5.50 已发布语义：legacy_sync 读写能力按代理类型上报，心跳不做写探测。
                        legacyRead = true;
                        legacyWrite = true;
                    }
                    var capabilities = BuildCapabilities(_config, hasReader, false, accessWrite,
                        controllerUpload, accessRead, legacyWrite, legacyRead, accessCardQuery);
#if PMS_SITE_ASSISTANT
                    capabilities["roomTransfer"] = _config.Kind=="access_gateway" && accessWrite && controllerUpload;
                    capabilities["roomEdit"] = _config.Kind=="legacy_sync" && legacyWrite;
                    capabilities["cardDesk"] = (_config.Kind=="issuer" && hasReader) || _config.Kind=="legacy_sync" || _config.Kind=="access_gateway";
#endif
                    _api.Heartbeat(capabilities);
#if PMS_SITE_ASSISTANT
                    if (_api.DeskPending && capabilities["cardDesk"])
                    {
                        var deskJob=_api.ClaimDesk();
                        if(deskJob!=null){ HandleDesk(deskJob); continue; }
                    }
#endif
                    AgentStatus.MarkConnected();
                    string message = "PMS 心跳正常";
                    if (_config.Kind == "issuer" && !capabilities["cardWrite"])
                        message = hasReader ? "PMS 已连接，读卡器已识别，现场发卡模板未就绪" : "PMS 已连接，等待 ACR122U 读卡器";
                    SetConnectionState(true, message);
                    if (_config.Kind == "legacy_sync")
                    {
                        if (DateTime.UtcNow >= _nextCardIndex && Interlocked.CompareExchange(ref _indexBusy,1,0)==0)
                            ThreadPool.QueueUserWorkItem(delegate { SyncCardIndex(stopSignal); });
                        var cardCheckTask = _api.ClaimLegacyCardCheck();
                        if (cardCheckTask != null)
                        {
                            HandleLegacyCardCheck(cardCheckTask);
                            if (Wait(stopSignal, _config.PollIntervalMs)) return;
                            continue;
                        }
                        var historyTask = _api.ClaimLegacyHistory();
                        if (historyTask != null)
                        {
                            HandleLegacyHistory(historyTask);
                            if (Wait(stopSignal, _config.PollIntervalMs)) return;
                            continue;
                        }
                    }
                    if (_config.Kind == "access_gateway")
                    {
                        var permissionTask = _api.ClaimAccessPermissions();
                        if (permissionTask != null)
                        {
                            HandleAccessPermissions(permissionTask);
                            if (Wait(stopSignal, _config.PollIntervalMs)) return;
                            continue;
                        }
                        var authorizationTask = _api.ClaimHistoryAuthorization();
                        if (authorizationTask != null)
                        {
                            HandleHistoryAuthorization(authorizationTask);
                            if (Wait(stopSignal, _config.PollIntervalMs)) return;
                            continue;
                        }
                    }
                    if (_config.Kind == "issuer" && hasReader)
                    {
                        IssueTiming timing = null;
                        var next = ClaimIssuer(delegate {
                            timing = new IssueTiming();
                            return timing.Measure("领取请求", _api.Claim);
                        }, ms => Wait(stopSignal, ms), _config.PollIntervalMs);
                        if (next == null) continue;
                        if (next.action == "write_card")
                        {
                            if (IssueCard(next, stopSignal, timing)) continue;
                        }
                        else Handle(next, true);
                    }
                    else
                    {
                        var task = _api.Claim();
                        if (task != null) Handle(task, hasReader);
                    }
                }
                catch (Exception exception)
                {
                    Console.Error.WriteLine(DateTime.Now.ToString("s") + " " + exception.Message);
                    SetConnectionState(false, exception.Message);
                }
                if (Wait(stopSignal, _config.PollIntervalMs)) return;
            }
        }

        private void RunParking(WaitHandle stopSignal)
        {
            var heartbeat = new ParkingHeartbeat(_parkingWriteProbe, delegate(bool writable)
            {
                _parkingHeartbeat(BuildCapabilities(_config, true, writable, false, false, false, false, false, false));
            }, delegate(bool connected, string message)
            {
                SetConnectionState(connected, message);
                if (connected && _api != null)
                {
                    try { AgentStatus.MarkConnected(); } catch { }
                }
            }, stopSignal, Math.Max(10, Math.Min(_config.PollIntervalMs, 2500)), 30000, 60000);
            try
            {
                heartbeat.Start();
                while (stopSignal == null || !stopSignal.WaitOne(0))
                {
                    try
                    {
                        if (_parkingWork != null) _parkingWork(stopSignal);
                        else RunParkingWork(stopSignal);
                    }
                    catch (Exception exception)
                    {
                        // Queue/SQL failures are not heartbeat failures. Individual task
                        // handlers retain their existing result and controller semantics.
                        Console.Error.WriteLine(DateTime.Now.ToString("s") + " " + exception.Message);
                    }
                    if (Wait(stopSignal, _config.PollIntervalMs)) break;
                }
            }
            finally
            {
                heartbeat.Dispose();
                SetConnectionState(false, "停车代理已停止");
            }
        }

        private void RunParkingWork(WaitHandle stopSignal)
        {
            // One queue thread only: no concurrent writes or controller tasks.
            if (stopSignal != null && stopSignal.WaitOne(0)) return;
            var operation = _api.ClaimParkingOperation();
            if (operation != null) { HandleParkingOperation(operation); return; }
            if (stopSignal != null && stopSignal.WaitOne(0)) return;
            var owner = _api.ClaimParkingOwnerUpdate();
            if (owner != null) { HandleParkingOwnerUpdate(owner); return; }
            if (stopSignal != null && stopSignal.WaitOne(0)) return;
            var query = _api.ClaimParkingQuery();
            if (query != null) { HandleParkingQuery(query); return; }
            if (stopSignal != null && stopSignal.WaitOne(0)) return;
            var task = _api.Claim();
            if (task != null) Handle(task, true);
        }

        private static bool Wait(WaitHandle stopSignal, int milliseconds)
        {
            if (stopSignal == null)
            {
                Thread.Sleep(milliseconds);
                return false;
            }
            return stopSignal.WaitOne(milliseconds);
        }

        internal static Dictionary<string, bool> BuildCapabilities(AgentConfig config, bool hasReader)
        {
            return BuildCapabilities(config, hasReader, false);
        }

        internal static Dictionary<string, bool> BuildCapabilities(AgentConfig config, bool hasReader, bool parkingWrite)
        {
            return BuildCapabilities(config, hasReader, parkingWrite, false);
        }

        internal static Dictionary<string, bool> BuildCapabilities(AgentConfig config, bool hasReader, bool parkingWrite, bool accessWrite)
        {
            return BuildCapabilities(config, hasReader, parkingWrite, accessWrite, false);
        }

        internal static Dictionary<string, bool> BuildCapabilities(AgentConfig config, bool hasReader, bool parkingWrite, bool accessWrite, bool controllerUpload)
        {
            // 兼容旧调用：没有探测结果时沿用「按代理身份」的保守默认，供 --connect-test 等场景使用。
            return BuildCapabilities(config, hasReader, parkingWrite, accessWrite, controllerUpload,
                config.Kind == "access_gateway", config.Kind == "legacy_sync", config.Kind == "legacy_sync", false);
        }

        internal static Dictionary<string, bool> BuildCapabilities(
            AgentConfig config, bool hasReader, bool parkingWrite, bool accessWrite,
            bool controllerUpload, bool accessRead, bool legacyWrite, bool legacyRead, bool accessCardQuery)
        {
            var cardProfilesReady = false;
            if (config.Kind == "issuer" && hasReader)
            {
                try
                {
                    CardProfiles.Load(config.CardProfileFile());
                    cardProfilesReady = true;
                }
                catch { cardProfilesReady = false; }
            }
            return new Dictionary<string, bool>
            {
                { "pcscReader", hasReader },
                { "cardWrite", cardProfilesReady },
                { "legacyDbRead", config.Kind == "legacy_sync" && legacyRead },
                { "legacyDbWrite", config.Kind == "legacy_sync" && legacyWrite },
                { "accessDbRead", config.Kind == "access_gateway" && accessRead },
                { "accessDbWrite", config.Kind == "access_gateway" && accessWrite },
                { "accessCardQuery", config.Kind == "access_gateway" && accessCardQuery },
                { "parkingDbRead", config.Kind == "parking_gateway" },
                { "parkingDbWrite", config.Kind == "parking_gateway" && parkingWrite },
                { "parkingRenewalRangeV1", config.Kind == "parking_gateway" && parkingWrite },
                { "parkingReceiptQueryV1", config.Kind == "parking_gateway" },
                { "parkingSelectiveDownloadV1", config.Kind == "parking_gateway" && parkingWrite },
                { "parkingVehiclePreservationV1", config.Kind == "parking_gateway" && parkingWrite },
                { "parkingFamilyTypeExpiryV1", config.Kind == "parking_gateway" && parkingWrite },
                { "parkingValidityReversalV1", config.Kind == "parking_gateway" && parkingWrite },
                { "controllerUpload", config.Kind == "access_gateway" && controllerUpload },
                { "historicalAccessGrant", config.Kind == "access_gateway" && accessWrite && controllerUpload },
                { "remoteDoorControl", config.Kind == "access_gateway" && accessWrite && controllerUpload }
            };
        }

        /**
         * .88 只读查询能力：五项查询（房号/卡号含补零变体/姓名/最近通行/楼栋权限）真实执行通过才上报 true。
         * 10 分钟刷新一次，后台线程探测，不阻塞心跳（API 侧 15 秒无心跳即判离线）；
         * 任何探测异常都只让 accessCardQuery 保持 false，绝不影响心跳和其它能力。
         */
        private bool AccessCardQueryCapability()
        {
            if (DateTime.UtcNow < _nextAccessCardQueryProbeAt || _accessQueryProbeRunning) return _accessCardQuery;
            _nextAccessCardQueryProbeAt = DateTime.UtcNow.AddMinutes(10);
            _accessQueryProbeRunning = true;
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    _accessCardQuery = AccessDatabaseQuery.ProbeCapability(
                        _config, LoadOptionalSecret("iccard-db-password.dat")).canQuery;
                }
                catch
                {
                    _accessCardQuery = false;
                }
                finally
                {
                    _accessQueryProbeRunning = false;
                }
            });
            return _accessCardQuery;
        }

        private void HandleLegacyHistory(LegacyHistoryTask task)
        {
            try
            {
                var result = task.roomKey == "__recent_js_cards__"
                    ? LegacyDatabase.GetRecentCards(_config, LoadSecret("legacy-db-password.dat"))
                    : LegacyDatabase.GetHistory(_config, LoadSecret("legacy-db-password.dat"), task.roomKey);
                _api.ReportLegacyHistory(new LegacyHistoryReport
                {
                    snapshotId = task.snapshotId,
                    result = "success",
                    issuedCount = result.issuedCount,
                    nextSequence = result.nextSequence,
                    history = result.history
                });
                RecordActivity("查询门禁卡", task.roomKey, true, "查到 " + result.history.Count + " 张历史卡");
            }
            catch (Exception exception)
            {
                _api.ReportLegacyHistory(new LegacyHistoryReport
                {
                    snapshotId = task.snapshotId,
                    result = task.roomKey == "__recent_js_cards__" ? "failed" : "retry",
                    errorMessage = exception.Message
                });
                RecordActivity("查询门禁卡", task.roomKey, false, exception.Message);
            }
        }

        private void HandleParkingQuery(ParkingQueryTask task)
        {
            try
            {
                var rows = task.queryKind == "movement"
                    ? ParkingDatabase.SearchMovementsBoth(_config, LoadSecret("parking-db-password.dat"),
                        LoadOptionalSecret("parking-movement-db-password.dat"), task.term, task.startDate, task.endDate)
                    : task.queryKind == "fee_detail"
                        ? ParkingDatabase.SearchFeeDetail(_config, LoadSecret("parking-db-password.dat"),
                            task.startDate, task.endDate, task.term.Split(':')[0],
                            int.Parse(task.term.Split(':')[1], System.Globalization.CultureInfo.InvariantCulture), task.database)
                    : task.queryKind == "fee_report"
                        ? ParkingDatabase.SearchFeeReport(_config, LoadSecret("parking-db-password.dat"),
                            LoadOptionalSecret("parking-movement-db-password.dat"), task.startDate, task.endDate)
                        : task.queryKind == "identity_list"
                            ? ParkingDatabase.ListByIdentityBoth(_config, LoadSecret("parking-db-password.dat"), task.term)
                        : ParkingDatabase.SearchBoth(_config, LoadSecret("parking-db-password.dat"), task.term);
                _api.ReportParkingQuery(new ParkingQueryReport
                {
                    queryId = task.queryId,
                    result = "success",
                    rows = rows
                });
                RecordActivity(task.queryKind == "identity_list" ? "拉取" + task.term + "清单" : task.queryKind == "fee_report" ? "查询停车金额报表" : task.queryKind == "fee_detail" ? "查询停车金额明细" : task.queryKind == "movement" ? "查询车牌进出记录" : "查询停车记录", task.term, true, "查到 " + rows.Count + " 条数据");
            }
            catch (Exception exception)
            {
                _api.ReportParkingQuery(new ParkingQueryReport
                {
                    queryId = task.queryId,
                    result = "retry",
                    errorMessage = exception.Message
                });
                RecordActivity(task.queryKind == "identity_list" ? "拉取" + task.term + "清单" : task.queryKind == "fee_report" ? "查询停车金额报表" : task.queryKind == "fee_detail" ? "查询停车金额明细" : task.queryKind == "movement" ? "查询车牌进出记录" : "查询停车记录", task.term, false, exception.Message);
            }
        }

        private void HandleParkingOwnerUpdate(ParkingOwnerUpdateTask task)
        {
            var target = task.database + " 住户 #" + task.externalOwnerId;
            ParkingOwnerValues values;
            try
            {
                values = ParkingDatabase.UpdateOwner(_config, LoadSecret("parking-db-password.dat"), task);
            }
            catch (ParkingOwnerConflictException exception)
            {
                _api.ReportParkingOwnerUpdate(new ParkingOwnerUpdateReport
                {
                    taskId = task.taskId,
                    result = "failed",
                    errorMessage = exception.Message
                });
                RecordActivity("更新停车住户资料", target, false, exception.Message);
                return;
            }
            catch (Exception exception)
            {
                _api.ReportParkingOwnerUpdate(new ParkingOwnerUpdateReport
                {
                    taskId = task.taskId,
                    result = IsTransientParkingFailure(exception) ? "retry" : "failed",
                    errorMessage = exception.Message
                });
                RecordActivity("更新停车住户资料", target, false, exception.Message);
                return;
            }
            // 写库已提交后，回报网络失败不等于写入失败。由租约重领和读回幂等确认，不能再发 failed。
            _api.ReportParkingOwnerUpdate(new ParkingOwnerUpdateReport { taskId = task.taskId, result = "success", values = values });
            RecordActivity("更新停车住户资料", target, true, "已写入旧系统并读回验证");
        }

        private void HandleParkingOperation(ParkingOperationTask task)
        {
            var target = task.database + " " + task.kind + " " + (Value(task.payload, "plate") ?? Value(task.payload, "newPlate") ?? "车牌");
            Dictionary<string, object> result;
            try
            {
                result = ParkingDatabase.ExecuteOperation(_config, LoadSecret("parking-db-password.dat"), task);
            }
            catch (Exception exception)
            {
                _api.ReportParkingOperation(new ParkingOperationReport
                {
                    taskId = task.taskId,
                    result = IsTransientParkingFailure(exception) ? "retry" : "failed",
                    errorMessage = exception.Message
                });
                RecordActivity("停车业务操作", target, false, exception.Message);
                return;
            }
            // A lost/rejected receipt after commit is an unknown report outcome, never an execution failure.
            // Preservation operations recover only against their durable pre-write task snapshot.
            _api.ReportParkingOperation(new ParkingOperationReport { taskId = task.taskId, result = "success", values = result });
            RecordActivity("停车业务操作", target, true, "已调用旧系统存储过程并读回验证");
        }

        private static string Value(Dictionary<string, object> values, string key)
        {
            if (values == null || !values.ContainsKey(key) || values[key] == null) return null;
            return Convert.ToString(values[key]);
        }

        private static bool IsTransientParkingFailure(Exception exception)
        {
            var sql = exception as System.Data.SqlClient.SqlException;
            if (sql == null) return exception is TimeoutException;
            foreach (System.Data.SqlClient.SqlError error in sql.Errors)
            {
                if (error.Number == -2 || error.Number == 1205 || error.Number == 233 || error.Number == 10053 ||
                    error.Number == 10054 || error.Number == 10060) return true;
            }
            return false;
        }

        private void SyncCardIndex(WaitHandle stop)
        {
            try
            {
                var api = _api.ForIndependentWork();
                while (stop==null || !stop.WaitOne(0))
                {
                    var page=api.ClaimIndexPage();
                    if(page==null) break;
                    var rows=LegacyDatabase.ReadCardIndex(_config,LoadSecret("legacy-db-password.dat"),page);
                    if(!api.ReportIndexPage(page,rows) || Wait(stop,200)) break;
                }
                _nextCardIndex=DateTime.UtcNow.AddMinutes(1);
            }
            catch(Exception ex)
            {
                _nextCardIndex=DateTime.UtcNow.AddSeconds(65);
                RecordActivity("捷顺卡号索引同步","分页读取",false,ex.GetType().Name);
            }
            finally {Interlocked.Exchange(ref _indexBusy,0);}
        }

        private void HandleLegacyCardCheck(LegacyCardCheckTask task)
        {
            try
            {
                var matches = LegacyDatabase.FindCard(_config, LoadSecret("legacy-db-password.dat"), task.icCardNo);
                var allocatedIcNo = matches.Count == 0
                    ? LegacyDatabase.FindAvailableIcNo(_config, LoadSecret("legacy-db-password.dat"), task.reservedLegacyIcNos)
                    : (int?)null;
                _api.ReportLegacyCardCheck(new LegacyCardCheckReport
                {
                    checkId = task.checkId,
                    result = "success",
                    matches = matches,
                    allocatedIcNo = allocatedIcNo
                });
                RecordActivity("检查卡号", task.icCardNo, true, matches.Count == 0 ? "未发现重复卡" : "发现 " + matches.Count + " 条已有记录");
            }
            catch (Exception exception)
            {
                _api.ReportLegacyCardCheck(new LegacyCardCheckReport
                {
                    checkId = task.checkId,
                    result = "retry",
                    errorMessage = exception.Message
                });
                RecordActivity("检查卡号", task.icCardNo, false, exception.Message);
            }
        }

        private void HandleAccessPermissions(AccessPermissionTask task)
        {
            try
            {
                var permissions = AccessGatewayDatabase.FindPermissions(
                    _config,
                    LoadSecret("iccard-db-password.dat"),
                    task.cards);
                _api.ReportAccessPermissions(new AccessPermissionReport
                {
                    snapshotId = task.snapshotId,
                    result = "success",
                    permissions = permissions
                });
                RecordActivity("查询门禁权限", DescribeCards(task.cards), true, "已核对 " + permissions.Length + " 张卡的设备权限");
            }
            catch (Exception exception)
            {
                _api.ReportAccessPermissions(new AccessPermissionReport
                {
                    snapshotId = task.snapshotId,
                    result = "retry",
                    errorMessage = exception.Message
                });
                RecordActivity("查询门禁权限", DescribeCards(task.cards), false, exception.Message);
            }
        }

        private void HandleHistoryAuthorization(AgentTask task)
        {
            try
            {
                if (String.Equals(task.operation, "controller_detect", StringComparison.OrdinalIgnoreCase) ||
                    String.Equals(task.operation, "remote_open", StringComparison.OrdinalIgnoreCase) ||
                    String.Equals(task.operation, "temporary_open", StringComparison.OrdinalIgnoreCase) ||
                    String.Equals(task.operation, "restore_normal", StringComparison.OrdinalIgnoreCase))
                {
                    var doorResults = AccessControllerUploader.ExecuteDoorOperation(
                        _config, LoadSecret("iccard-db-password.dat"), task);
                    var doorFailed = AccessControllerUploader.HasDoorOperationFailures(task.operation, doorResults);
                    _api.ReportHistoryAuthorization(new AccessCardAuthorizationReport
                    {
                        taskId = task.taskId,
                        result = doorFailed ? "retry" : "success",
                        controllerResults = doorResults,
                        errorMessage = doorFailed ? AccessControllerUploader.DoorOperationFailureMessage(doorResults) : null
                    });
                    RecordActivity(AccessControllerUploader.DoorOperationLabel(task.operation),
                        task.targetBuildings != null && task.targetBuildings.Length > 0
                            ? task.targetBuildings[0].buildingNo + "号楼" : "未知门禁",
                        !doorFailed,
                        doorFailed ? AccessControllerUploader.DoorOperationFailureMessage(doorResults) : "控制器已确认");
                    return;
                }
                if (String.Equals(task.operation, "controller_revoke", StringComparison.OrdinalIgnoreCase))
                {
                    var removalResults = AccessControllerUploader.ExecutePerBuilding(task, delegate(AgentTask single)
                    {
                        var removed = AccessControllerUploader.Revoke(_config, LoadSecret("iccard-db-password.dat"), single);
                        return AccessGatewayDatabase.RemovePermissions(_config, LoadSecret("iccard-db-password.dat"), single, removed);
                    });
                    var removalFailed = AccessControllerUploader.HasRemovalFailures(task.targetBuildings, removalResults);
                    var removalError = removalFailed
                        ? AccessControllerUploader.RemovalFailureMessage(task.targetBuildings, removalResults) : null;
                    _api.ReportHistoryAuthorization(new AccessCardAuthorizationReport
                    {
                        taskId = task.taskId,
                        result = removalFailed ? "retry" : "success",
                        controllerResults = removalResults,
                        errorMessage = removalError
                    });
                    RecordActivity("撤销门栋权限", task.wgCardNo, !removalFailed,
                        removalFailed ? removalError : "控制器和门禁数据库权限均已删除");
                    return;
                }
                var databaseOnly = String.Equals(task.operation, "access_database_only", StringComparison.OrdinalIgnoreCase);
                var controllerResults = AccessControllerUploader.ExecutePerBuilding(task, delegate(AgentTask single)
                {
                    var written = AccessGatewayDatabase.Activate(_config, LoadSecret("iccard-db-password.dat"), single);
                    return databaseOnly ? written : AttachIcCardWarnings(written,
                        AccessControllerUploader.Upload(_config, LoadSecret("iccard-db-password.dat"), single));
                });
                var failed = controllerResults.OfType<AccessControllerUploadResult>().Any(row => row.status == "controller_failed")
                    || (!databaseOnly && AccessControllerUploader.HasFailures(controllerResults));
                _api.ReportHistoryAuthorization(new AccessCardAuthorizationReport
                {
                    taskId = task.taskId,
                    result = failed ? "retry" : "success",
                    controllerResults = controllerResults,
                    errorMessage = failed ? AccessControllerUploader.FailureMessage(controllerResults) : null
                });
                var accessMessage = failed ? AccessControllerUploader.FailureMessage(controllerResults)
                    : databaseOnly ? "门禁管理系统数据库写入完成" : "数据库写入和控制器下发完成";
                var accessWarning = FirstWarning(controllerResults);
                if (!String.IsNullOrWhiteSpace(accessWarning)) accessMessage += "；警告：" + accessWarning;
                RecordActivity(databaseOnly ? "添加门禁数据库" : "下发门禁控制器", task.wgCardNo, !failed, accessMessage);
            }
            catch (Exception exception)
            {
                _api.ReportHistoryAuthorization(new AccessCardAuthorizationReport
                {
                    taskId = task.taskId,
                    result = "retry",
                    errorMessage = exception.Message
                });
                RecordActivity("追加门栋权限", task.wgCardNo, false, exception.Message);
            }
        }

        /** iCCard 去前导零可能产生 warning；把写库警告带到控制器结果，便于页面/活动日志审计。 */
        internal static object[] AttachIcCardWarnings(object[] written, object[] results)
        {
            var warning = FirstWarning(written);
            if (String.IsNullOrWhiteSpace(warning) || results == null) return results;
            foreach (var item in results)
            {
                var row = item as AccessControllerUploadResult;
                if (row == null) continue;
                row.warning = String.IsNullOrWhiteSpace(row.warning) ? warning : row.warning + "；" + warning;
            }
            return results;
        }

        internal static string FirstWarning(object[] results)
        {
            if (results == null) return null;
            foreach (var item in results)
            {
                var written = item as AccessDatabaseWriteResult;
                if (written != null && !String.IsNullOrWhiteSpace(written.warning)) return written.warning;
                var uploaded = item as AccessControllerUploadResult;
                if (uploaded != null && !String.IsNullOrWhiteSpace(uploaded.warning)) return uploaded.warning;
            }
            return null;
        }

        private static string DescribeCards(AccessPermissionTaskCard[] cards)
        {
            if (cards == null || cards.Length == 0) return "未提供卡号";
            var first = !String.IsNullOrWhiteSpace(cards[0].wgCardNo) ? cards[0].wgCardNo : cards[0].icCardNo;
            return cards.Length == 1 ? first : first + " 等 " + cards.Length + " 张卡";
        }

        internal static AgentReport VerifyOriginal(AgentTask task, CardInspection card)
        {
            bool ok = task.action=="review_card" && task.legacyIcNo.HasValue && card!=null &&
                card.State==PropertyCardState.Authorized && card.Uid==task.icCardNo && card.IcNo==task.legacyIcNo;
            return new AgentReport { itemId=task.itemId,reviewAttempt=task.attempt,result=ok?"success":"failed",
                icCardNo=ok?card.Uid:null,reviewedIcNo=ok?card.IcNo:null,
                errorMessage=ok?null:"原卡只读核对未通过，未写卡" };
        }

        // Only issuer claims run between heartbeats. Idle readers never open a card session.
        internal static AgentTask ClaimIssuer(Func<AgentTask> claim, Func<int, bool> wait, int interval)
        {
            for (int i = 0; i < 4; i++)
            {
                var task = claim();
                if (task != null) return task;
                if (wait(interval / 4 + (i < interval % 4 ? 1 : 0))) break;
            }
            return null;
        }

        internal static Dictionary<string, object> PollPreflight(Func<Dictionary<string, object>> query, Func<int, bool> wait)
        {
            // Keep the original lease while .80 checks the card. No new claim or background write.
            var elapsed = System.Diagnostics.Stopwatch.StartNew();
            var result = query();
            foreach (int delay in new[] { 300, 350, 400, 450, 500, 550, 600 })
            {
                object status;
                if (!result.TryGetValue("status", out status) || !Object.Equals(status, "pending") ||
                    elapsed.ElapsedMilliseconds + delay > 4000 || wait(delay)) break;
                result = query();
            }
            return result;
        }

        // True when the next claim can start immediately. Transient failures retain the normal backoff.
        private bool IssueCard(AgentTask task, WaitHandle stop, IssueTiming timing)
        {
            string uid = null;
            string message = null;
            bool verified = false, reported = false, terminal = false;
            try
            {
                try
                {
                    uid = timing.Measure("读卡号", CardReader.ReadUid);
                    var check = timing.Measure("查重及分号", () => PollPreflight(
                        () => _api.CardPreflight(task.itemId, uid), ms => Wait(stop, ms)));
                    var status = check.ContainsKey("status") ? Convert.ToString(check["status"]) : "error";
                    message = check.ContainsKey("message") ? Convert.ToString(check["message"]) : "卡片查重未返回结果";
                    if (status == "duplicate") { message = "已停止本次写卡，请查看原单"; terminal = true; return true; } // 服务端已处理，不能再回报或写入。
                    if (status == "clear" && check.ContainsKey("allocatedIcNo") && check["allocatedIcNo"] != null)
                    {
                        if (stop != null && stop.WaitOne(0)) throw new InvalidOperationException("发卡助手正在停止，尚未写入");
                        int number = Convert.ToInt32(check["allocatedIcNo"]);
                        var profiles = timing.Measure("载入模板", () => CardProfiles.Load(_config.CardProfileFile()));
                        CardReader.AuthorizeMainGate(profiles, number, uid, timing);
                        verified = true;
                        message = "写卡并回读成功";
                    }
                    else if (status == "clear") message = ".80 尚未返回唯一 ICNO";
                }
                catch (Exception error)
                {
                    message = error.Message;
                    terminal = error is InvalidOperationException && uid != null &&
                        (message == "非本小区卡" || message == "非枫桦景苑卡或卡片损坏，已停止写入" ||
                         message == "卡片已更换，请核对原卡" || message == "此卡已授权，请核对原发卡记录" ||
                         message == "大铁门授权回读校验失败");
                }
                // A failed result upload or activity write must never send a second, contradictory result.
                var receipt = new AgentReport { itemId = task.itemId, result = verified ? "success" : "retry",
                    icCardNo = verified ? uid : null, errorMessage = verified ? null : message,
                    cardTimingMs = uid == null ? null : timing.Snapshot() };
                timing.MeasureAction("上报", () => _api.Report(receipt));
                reported = true;
                if (uid == null && message == "请将门禁卡放到 ACR122U 上")
                {
                    // 等卡时只在本地检查有无卡，避免增加无卡回执和网络请求。
                    for (int left = _config.PollIntervalMs; left > 0; left -= 200)
                        if (Wait(stop, Math.Min(200, left)) || CardReader.HasCardPresent()) break;
                    return true;
                }
                return verified || terminal;
            }
            finally
            {
                if (uid != null)
                {
                    var detail = verified && !reported ? "写卡回读成功，上报未确认，勿重写" :
                        verified || terminal ? message : "查重或发卡未完成";
                    try { RecordActivity("枫桦景苑大铁门授权", uid, verified && reported, detail + " · " + timing); }
                    catch (Exception logError) { Console.Error.WriteLine("发卡计时保存失败：" + logError.GetType().Name); }
                }
            }
        }

        private void Handle(AgentTask task, bool hasReader)
        {
            if (_config.Kind=="issuer" && task.action=="review_card")
            {
                CardInspection card=null;
                try {
                    if(hasReader && CardReader.HasCardPresent())
                        card=CardReader.Inspect(CardProfiles.Load(_config.CardProfileFile()));
                } catch (Exception) { /* 不将读卡异常转入写卡路径。 */ }
                _api.Report(VerifyOriginal(task,card));
                return;
            }
            if (_config.Kind=="issuer" && task.action!="write_card") return;
            if (_config.Kind == "issuer" && !hasReader)
            {
                _api.Report(new AgentReport
                {
                    itemId = task.itemId,
                    result = "retry",
                    errorMessage = "未检测到 ACR122U，请检查 USB 和 PC/SC 驱动"
                });
                return;
            }
            if (_config.Kind == "access_gateway" && task.action == "activate_access")
            {
                try
                {
                    var controllerResults = AccessControllerUploader.ActivateIssuedCard(task,
                        single => AccessGatewayDatabase.Activate(_config, LoadSecret("iccard-db-password.dat"), single),
                        single => AccessControllerUploader.Upload(_config, LoadSecret("iccard-db-password.dat"), single));
                    var failed = AccessControllerUploader.HasFailures(controllerResults);
                    var failureMessage = failed ? AccessControllerUploader.IssuanceFailureMessage(controllerResults) : null;
                    _api.Report(new AgentReport
                    {
                        itemId = task.itemId,
                        result = !failed ? "success" : AccessControllerUploader.NeedsManualUpload(controllerResults) ? "failed" : "retry",
                        controllerResults = controllerResults,
                        errorMessage = failureMessage == null || failureMessage.Length <= 500 ? failureMessage : failureMessage.Substring(0, 500)
                    });
                    var accessMessage = failed
                        ? failureMessage
                        : "数据库写入和控制器下发完成";
                    var accessWarning = FirstWarning(controllerResults);
                    if (!String.IsNullOrWhiteSpace(accessWarning)) accessMessage += "；警告：" + accessWarning;
                    RecordActivity("下发门禁权限", task.wgCardNo, !failed, accessMessage);
                }
                catch (Exception exception)
                {
                    _api.Report(new AgentReport
                    {
                        itemId = task.itemId,
                        result = "retry",
                        errorMessage = exception.Message
                    });
                    RecordActivity("下发门禁权限", task.wgCardNo, false, exception.Message);
                }
                return;
            }
            if (_config.Kind == "legacy_sync" && task.action == "sync_legacy")
            {
                try
                {
                    var result = LegacyDatabase.SyncIssuedCard(_config, LoadSecret("legacy-db-password.dat"), task);
                    _api.Report(new AgentReport
                    {
                        itemId = task.itemId,
                        result = "success",
                        legacyPersonNo = result.PersonNo,
                        legacyHouseSequence = result.HouseSequence
                    });
                    RecordActivity("同步捷顺发卡记录", task.icCardNo, true, "人员和卡片已事务写入并回读验证");
                }
                catch (Exception exception)
                {
                    _api.Report(new AgentReport { itemId = task.itemId, result = "retry", errorMessage = exception.Message });
                    RecordActivity("同步捷顺发卡记录", task.icCardNo, false, exception.Message);
                }
                return;
            }
            // 默认拒绝产生真实副作用；硬件和旧库适配器通过验收后逐项替换此分支。
            _api.Report(new AgentReport
            {
                itemId = task.itemId,
                result = "retry",
                errorMessage = "代理已连通，但该写入适配器尚未通过现场验收"
            });
        }

        private string LoadSecret(string legacyFileName)
        {
            if (_secretProvider != null) return _secretProvider(legacyFileName);
            return SecretStore.Load(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, legacyFileName));
        }

        private string LoadOptionalSecret(string legacyFileName)
        {
            if (_secretProvider != null) return _secretProvider(legacyFileName);
            var path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, legacyFileName);
            return File.Exists(path) ? SecretStore.Load(path) : null;
        }

        private void SetConnectionState(bool connected, string message)
        {
            if (_connectionState != null) _connectionState(connected, message);
        }

        private void RecordActivity(string operation, string target, bool success, string message)
        {
            if (_activity == null) return;
            _activity(new AgentActivity
            {
                OccurredAt = DateTimeOffset.Now,
                Operation = operation,
                Target = target,
                Success = success,
                Message = message
            });
        }
    }
}
