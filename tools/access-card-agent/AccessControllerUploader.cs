using System;
using System.Collections.Generic;
using System.Data.OleDb;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;

namespace Pms.AccessCardAgent
{
    internal sealed class AccessControllerUploadResult
    {
        public int buildingId { get; set; }
        public string buildingNo { get; set; }
        public string accessSystem { get; set; }
        public string status { get; set; }
        public string controller { get; set; }
        public string door { get; set; }
        public string protocol { get; set; }
        public string acknowledgement { get; set; }
        public string warning { get; set; }
        public string error { get; set; }
        public bool accessDatabaseWritten { get; set; }
        public bool deviceOffline { get; set; }
    }

    /**
     * 通过现场原管理软件的通信 DLL 下发单卡权限。
     * 只在控制器的真实回包通过原 SDK 校验后，才返回 controller_uploaded。
     */
    internal static class AccessControllerUploader
    {
        private const string MjSystemSerialSendMethod = "GetAndSendInfo34Or26";

        internal static object[] ExecutePerBuilding(AgentTask task, Func<AgentTask, object[]> execute)
        {
            var results = new List<object>();
            foreach (var target in task.targetBuildings ?? new AccessTargetBuilding[0])
            {
                try { results.AddRange(execute(task.ForBuilding(target))); }
                catch (Exception exception)
                {
                    results.Add(FailedResult(target, target.accessSystem, exception));
                }
            }
            return results.ToArray();
        }

        internal static object[] ActivateIssuedCard(AgentTask task, Func<AgentTask, object[]> writeDatabase,
            Func<AgentTask, object[]> upload)
        {
            return ExecutePerBuilding(task, delegate(AgentTask single)
            {
                var target = single.targetBuildings[0];
                var written = writeDatabase(single);
                if (!written.OfType<AccessDatabaseWriteResult>().Any(row =>
                    row.buildingId == target.id && row.status == "access_db_written"))
                    throw new InvalidOperationException("添加到二期门禁系统未获确认");
                AccessControllerUploadResult[] rows;
                try
                {
                    rows = upload(single).OfType<AccessControllerUploadResult>().ToArray();
                    if (rows.Length == 0) throw new InvalidOperationException("控制器未返回下发结果");
                }
                catch (Exception error)
                {
                    rows = new[] { FailedResult(target, target.accessSystem, error) };
                }
                foreach (var row in rows) row.accessDatabaseWritten = true;
                return AgentLoop.AttachIcCardWarnings(written, rows);
            });
        }

        internal static bool NeedsManualUpload(object[] results)
        {
            return results.OfType<AccessControllerUploadResult>().Any(row =>
                row.accessDatabaseWritten && row.deviceOffline && row.status == "controller_failed");
        }

        public static bool CanUpload(AgentConfig config)
        {
            string ignoredWg;
            string ignoredMj;
            return TryFindWgComm(config, out ignoredWg) && TryFindMjSystemSdk(config, out ignoredMj);
        }

        // Only check the configured, directly attached IPv4 controller. A blocked ICMP echo
        // or a routed address must not be mistaken for an offline controller.
        [DllImport("iphlpapi.dll",ExactSpelling=true)]
        private static extern int SendARP(uint destination,uint source,byte[] mac,ref int size);

        internal static bool FastManualCheck(AgentTask task,string mode)
        {
            return task!=null && task.taskId>0 && task.action=="authorize_existing_card" && mode=="IP" &&
                (task.operation=="controller_upload" || task.operation=="controller_revoke");
        }

        private static void CheckLocalController(AgentTask task,ControllerUploadRecord record)
        {
            System.Net.IPAddress ip;
            if(!FastManualCheck(task,record.CommMode)||!System.Net.IPAddress.TryParse(record.IpAddress,out ip))return;
            var dest=ip.GetAddressBytes();
            if(dest.Length!=4 || dest[0]>=224 || dest[0]==127 || dest[0]==0)return;
            try
            {
                foreach(var adapter in System.Net.NetworkInformation.NetworkInterface.GetAllNetworkInterfaces())
                {
                    if(adapter.OperationalStatus!=System.Net.NetworkInformation.OperationalStatus.Up ||
                       adapter.NetworkInterfaceType!=System.Net.NetworkInformation.NetworkInterfaceType.Ethernet)continue;
                    foreach(var entry in adapter.GetIPProperties().UnicastAddresses)
                    {
                        var src=entry.Address.GetAddressBytes();
                        if(src.Length!=4 || entry.IPv4Mask==null)continue;
                        var mask=entry.IPv4Mask.GetAddressBytes();
                        if(mask[0]!=255 || !Enumerable.Range(0,4).All(i=>(src[i]&mask[i])==(dest[i]&mask[i])))continue;
                        var mac=new byte[8];int size=mac.Length;
                        int code=SendARP(BitConverter.ToUInt32(dest,0),BitConverter.ToUInt32(src,0),mac,ref size);
                        if(code==67 || code==1231 || code==1232)
                            throw new TimeoutException("控制器离线，局域网内无响应");
                        return;
                    }
                }
            }
            catch(System.Net.NetworkInformation.NetworkInformationException) { }
            catch(PlatformNotSupportedException) { }
            catch(DllNotFoundException) { }
            catch(EntryPointNotFoundException) { }
        }

        public static object[] Upload(AgentConfig config, string password, AgentTask task)
        {
            if (task == null) throw new ArgumentNullException("task");
            var results = new List<object>();
            var icTargets = task.targetBuildings.Where(item => item.accessSystem == "iccard").ToArray();
            var mjTargets = task.targetBuildings.Where(item => item.accessSystem == "mjsystem").ToArray();

            if (icTargets.Length > 0)
            {
                try { results.AddRange(UploadIcCard(config, password, task, icTargets)); }
                catch (Exception exception) { results.AddRange(FailedResults(icTargets, "iccard", exception, false)); }
            }
            if (mjTargets.Length > 0)
            {
                try { results.AddRange(RunMjSystemSta(delegate { return UploadMjSystem(config, task, mjTargets).ToArray(); })); }
                catch (Exception exception) { results.AddRange(FailedResults(mjTargets, "mjsystem", exception, false)); }
            }
            return results.ToArray();
        }

        public static object[] Revoke(AgentConfig config, string password, AgentTask task)
        {
            if (task == null) throw new ArgumentNullException("task");
            var results = new List<object>();
            var icTargets = task.targetBuildings.Where(item => item.accessSystem == "iccard").ToArray();
            var mjTargets = task.targetBuildings.Where(item => item.accessSystem == "mjsystem").ToArray();
            if (icTargets.Length > 0)
            {
                try { results.AddRange(RevokeIcCard(config, password, task, icTargets)); }
                catch (Exception exception) { results.AddRange(FailedResults(icTargets, "iccard", exception, true)); }
            }
            if (mjTargets.Length > 0)
            {
                try { results.AddRange(RunMjSystemSta(delegate { return RevokeMjSystem(config, task, mjTargets).ToArray(); })); }
                catch (Exception exception) { results.AddRange(FailedResults(mjTargets, "mjsystem", exception, true)); }
            }
            return results.ToArray();
        }

        public static object[] ExecuteDoorOperation(AgentConfig config, string password, AgentTask task)
        {
            if (task == null) throw new ArgumentNullException("task");
            if (task.targetBuildings == null || task.targetBuildings.Length != 1)
                throw new InvalidOperationException("远程开门每次只允许选择一个楼栋");
            var target = task.targetBuildings[0];
            if (String.Equals(target.accessSystem, "mjsystem", StringComparison.OrdinalIgnoreCase))
            {
                if (!String.Equals(task.operation, "remote_open", StringComparison.OrdinalIgnoreCase))
                    return new object[] { DoorOperationFailed(target,
                        "MjSystem 当前只开放已现场验证的立即远程开门协议；设备检测和临时常开命令未发送") };
                try
                {
                    return RunMjSystemSta(delegate
                    {
                        return ExecuteMjSystemRemoteOpen(config, task, target);
                    });
                }
                catch (Exception exception) { return new object[] { DoorOperationFailed(target, exception.Message) }; }
            }
            if (!String.Equals(target.accessSystem, "iccard", StringComparison.OrdinalIgnoreCase))
                return new object[] { DoorOperationFailed(target, "不支持的门禁系统") };
            try
            {
                string dllPath;
                if (!TryFindWgComm(config, out dllPath))
                    throw new FileNotFoundException("找不到原门禁通信组件 iCCard-WGComm.dll，请确认 iCCard 安装目录完整");
                var vendor = new WgCommVendor(dllPath);
                using (var connection = Open(config.IcCardDatabasePath, password))
                {
                    var doorId = IcCardDoor(connection, target.buildingNo);
                    var record = ReadIcCardDoorRecord(connection, doorId);
                    var function = BuildIcCardDoorOperationFunction(task.operation, record.DoorNo, record.DoorDelay);
                    var frame = vendor.BuildOldControllerFrame(record.ControllerSn, function);
                    string response;
                    var result = vendor.Send(record.CommMode, record.IpAddress, record.Port, frame, out response);
                    if (result != 0 || String.IsNullOrWhiteSpace(response) ||
                        String.Equals(response.Trim(), frame.Trim(), StringComparison.OrdinalIgnoreCase))
                        throw new InvalidOperationException(target.buildingNo + "号楼控制器未确认命令（" +
                            record.IpAddress + ":" + record.Port + "，返回码 " + result.ToString(CultureInfo.InvariantCulture) + "）");
                    return new object[] { new AccessControllerUploadResult
                    {
                        buildingId = target.id, buildingNo = target.buildingNo, accessSystem = "iccard",
                        status = DoorOperationSuccessStatus(task.operation),
                        controller = record.ControllerName + " / SN " + record.ControllerSn,
                        door = record.DoorName, protocol = "iCCard 0x7E / " + record.CommMode,
                        acknowledgement = "控制器已确认，响应 " + Limit(response, 80)
                    } };
                }
            }
            catch (Exception exception) { return new object[] { DoorOperationFailed(target, exception.Message) }; }
        }

        private static object[] ExecuteMjSystemRemoteOpen(AgentConfig config, AgentTask task, AccessTargetBuilding target)
        {
            string sdkPath;
            if (!TryFindMjSystemSdk(config, out sdkPath))
                throw new FileNotFoundException("找不到 MjSystem 原生通信组件 ECardDerviceSDKMJ.dll，请确认 MjSystem 安装目录完整");
            using (var connection = OpenMjSystem(config.MjSystemDatabasePath))
            {
                var doorId = MjSystemDoor(connection, target.buildingNo);
                var record = ReadMjSystemDoorRecord(connection, doorId);
                using (var vendor = new MjSystemVendor(sdkPath))
                {
                    var frame = vendor.BuildRemoteOpenCommand(record);
                    string response;
                    var result = vendor.SendDoorCommand(record.CommMode, record.IpAddress, record.Port, frame, out response);
                    if (result != 0 || String.IsNullOrWhiteSpace(response))
                        throw new InvalidOperationException(target.buildingNo + "号楼控制器未确认远程开门（" +
                            record.ControllerName + " / " + record.CommMode + "）：" + DescribeMjSystemError(result, response));
                    return new object[] { new AccessControllerUploadResult
                    {
                        buildingId = target.id, buildingNo = target.buildingNo, accessSystem = "mjsystem",
                        status = DoorOperationSuccessStatus(task.operation),
                        controller = record.ControllerName + " / SN " + record.ControllerSnText,
                        door = record.DoorName, protocol = "MjSystem 原生 SDK 0x9E / 1A / " + record.CommMode,
                        acknowledgement = "控制器已确认，响应 " + Limit(response, 80)
                    } };
                }
            }
        }

        internal static string BuildIcCardDoorOperationFunction(string operation, long doorNo, long doorDelay)
        {
            if (doorNo < 1 || doorNo > 255) throw new InvalidOperationException("iCCard 门号超出协议范围");
            var door = doorNo.ToString("X2", CultureInfo.InvariantCulture);
            // 旧程序“总控制台”用 F110 + (26 + 门序号 - 1) 读取门状态；
            // 8110 还需要控制器当前记录索引，不适合只做在线检测。
            if (String.Equals(operation, "controller_detect", StringComparison.OrdinalIgnoreCase))
                return "F110" + (doorNo + 25L).ToString("X2", CultureInfo.InvariantCulture) + "00";
            if (String.Equals(operation, "remote_open", StringComparison.OrdinalIgnoreCase)) return "9D10" + door + "01";
            if (String.Equals(operation, "temporary_open", StringComparison.OrdinalIgnoreCase))
                return "8F10" + door + "01" + (doorDelay * 10L).ToString("X4", CultureInfo.InvariantCulture);
            if (String.Equals(operation, "restore_normal", StringComparison.OrdinalIgnoreCase))
                return "8F10" + door + "03" + (doorDelay * 10L).ToString("X4", CultureInfo.InvariantCulture);
            throw new InvalidOperationException("不支持的门禁操作：" + operation);
        }

        internal static object[] BuildMjSystemRemoteOpenArguments(string controllerSn, long doorNo)
        {
            if (doorNo < 1 || doorNo > 255) throw new InvalidOperationException("MjSystem 门号超出协议范围");
            var arguments = new object[48];
            for (var index = 0; index < arguments.Length; index++) arguments[index] = "";
            // IISSystem 4.02.1307 frmMacOpendoor 的电脑远程开门使用 1A，第一个业务参数为门序号。
            arguments[0] = "1A";
            arguments[1] = NormalizeMjSystemControllerSerial(controllerSn);
            arguments[2] = doorNo.ToString(CultureInfo.InvariantCulture);
            return arguments;
        }

        internal static void ValidateMjSystemRemoteOpenCommand(string command)
        {
            var normalized = (command ?? "").Trim();
            if (normalized.Length < 14 || !normalized.StartsWith("9E01", StringComparison.OrdinalIgnoreCase) ||
                !String.Equals(normalized.Substring(8, 2), "1A", StringComparison.OrdinalIgnoreCase) ||
                !normalized.EndsWith("9D", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("MjSystem 原生 SDK 返回的不是 1A 远程开门命令，本次未发送");
        }

        /**
         * 旧 iCCard 的“删除单卡门权限”不是新增命令 0711 的子命令。
         * 原程序 dfrmPrivilegeUpdate.uploadDeleted 实际构造 0811 + 序号 + 卡号 + 门号。
         */
        internal static string BuildIcCardDeleteFunction(long cardNo, long doorNo, int sequence)
        {
            var cardWithinGroup = cardNo % 100000L;
            var cardGroup = cardNo / 100000L;
            if (cardNo < 0 || cardWithinGroup > 65535L || cardGroup > 255L)
                throw new InvalidOperationException("WG 卡号不符合旧 iCCard 控制器规则");
            if (doorNo < 1 || doorNo > 255) throw new InvalidOperationException("iCCard 门号超出协议范围");
            if (sequence < 1 || sequence > 65535) throw new InvalidOperationException("iCCard 撤销序号超出协议范围");
            return "0811" + sequence.ToString("X4", CultureInfo.InvariantCulture) +
                cardWithinGroup.ToString("X4", CultureInfo.InvariantCulture) +
                cardGroup.ToString("X2", CultureInfo.InvariantCulture) +
                doorNo.ToString("X2", CultureInfo.InvariantCulture);
        }

        private static string DoorOperationSuccessStatus(string operation)
        {
            if (operation == "controller_detect") return "controller_detected";
            if (operation == "remote_open") return "door_opened";
            if (operation == "temporary_open") return "door_held_open";
            if (operation == "restore_normal") return "door_restored";
            return "controller_failed";
        }

        private static AccessControllerUploadResult DoorOperationFailed(AccessTargetBuilding target, string error)
        {
            return new AccessControllerUploadResult { buildingId = target.id, buildingNo = target.buildingNo,
                accessSystem = target.accessSystem, status = "controller_failed", error = error };
        }

        public static bool HasDoorOperationFailures(string operation, object[] results)
        {
            var expected = DoorOperationSuccessStatus(operation);
            return (results ?? new object[0]).OfType<AccessControllerUploadResult>()
                .Any(item => !String.Equals(item.status, expected, StringComparison.OrdinalIgnoreCase));
        }

        public static string DoorOperationFailureMessage(object[] results)
        {
            var failures = (results ?? new object[0]).OfType<AccessControllerUploadResult>()
                .Where(item => String.Equals(item.status, "controller_failed", StringComparison.OrdinalIgnoreCase))
                .Select(item => item.buildingNo + "号楼：" + (item.error ?? "控制器操作失败")).ToArray();
            return failures.Length == 0 ? null : String.Join("；", failures);
        }

        public static string DoorOperationLabel(string operation)
        {
            if (operation == "controller_detect") return "检测门禁控制器";
            if (operation == "remote_open") return "远程开门";
            if (operation == "temporary_open") return "临时常开";
            if (operation == "restore_normal") return "恢复门禁正常状态";
            return "门禁操作";
        }

        private static IEnumerable<object> FailedResults(
            IEnumerable<AccessTargetBuilding> targets, string accessSystem, Exception exception, bool removal)
        {
            foreach (var target in targets ?? Enumerable.Empty<AccessTargetBuilding>())
                yield return removal
                    ? (object)RemoveFailedResult(target, accessSystem, exception)
                    : FailedResult(target, accessSystem, exception);
        }

        internal static object[] FailedResultsForTest(
            IEnumerable<AccessTargetBuilding> targets, string accessSystem, Exception exception)
        {
            return FailedResults(targets, accessSystem, exception, false).ToArray();
        }

        /** 现场故障路径验收：只向指定 MjSystem 门控制器发送已存在的测试卡。 */
        public static object UploadMjSystemDoorForDiagnostic(AgentConfig config, string cardNo, string doorId)
        {
            return RunMjSystemSta(delegate { return UploadMjSystemDoorForDiagnosticCore(config, cardNo, doorId); });
        }

        private static object UploadMjSystemDoorForDiagnosticCore(AgentConfig config, string cardNo, string doorId)
        {
            if (!String.Equals(cardNo, "22345575", StringComparison.Ordinal) ||
                !String.Equals(doorId, "M0030-1", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("故障验收只允许测试卡 WG 22345575 和 26 号楼控制器 M0030-1");

            string mjSdkPath;
            if (!TryFindMjSystemSdk(config, out mjSdkPath))
                throw new FileNotFoundException("找不到 MjSystem 原生通信组件 ECardDerviceSDKMJ.dll，请确认 MjSystem 安装目录完整");
            var vendor = new MjSystemVendor(mjSdkPath);
            try
            {
                using (var connection = OpenMjSystem(config.MjSystemDatabasePath))
                {
                    var record = ReadMjSystemUploadRecord(connection, cardNo, doorId);
                    var cardProtocol = ResolveMjSystemCardProtocol(config.MjSystemDatabasePath);
                    var frame = vendor.BuildPermissionCommand(record, 1, cardProtocol);
                    string response;
                    var result = vendor.Send(
                        record.CommMode,
                        record.IpAddress,
                        record.Port,
                        frame,
                        IsMjSystemSerial(record.CommMode) ? cardProtocol : null,
                        out response);
                    if (result != 0)
                        throw new InvalidOperationException(
                            "26号楼控制器通信失败（" + record.ControllerName + " / " + record.CommMode + "）：" +
                            DescribeMjSystemError(result, response) + "。PMS 应保留为失败可重试，不得显示已下发");
                    return new AccessControllerUploadResult
                    {
                        buildingId = 26,
                        buildingNo = "26",
                        accessSystem = "mjsystem",
                        status = "controller_uploaded",
                        controller = record.ControllerName + " / SN " + record.ControllerSnText,
                        door = record.DoorName,
                        protocol = "MjSystem 原生 SDK 0x9E / " + record.CommMode,
                        acknowledgement = String.IsNullOrWhiteSpace(response) ? "控制器已确认" : "控制器已确认，响应 " + Limit(response, 80)
                    };
                }
            }
            finally
            {
                vendor.Dispose();
            }
        }

        internal static ApartmentState MjSystemApartmentForTest()
        {
            return RunMjSystemSta(delegate { return Thread.CurrentThread.GetApartmentState(); });
        }

        private static T RunMjSystemSta<T>(Func<T> action)
        {
            if (action == null) throw new ArgumentNullException("action");
            T result = default(T);
            Exception error = null;
            using (var completed = new ManualResetEvent(false))
            {
                var thread = new Thread(new ThreadStart(delegate
                {
                    var initialized = false;
                    try
                    {
                        var oleResult = OleInitialize(IntPtr.Zero);
                        if (oleResult < 0)
                            Marshal.ThrowExceptionForHR(oleResult);
                        initialized = true;
                        result = action();
                    }
                    catch (Exception exception)
                    {
                        error = exception;
                    }
                    finally
                    {
                        if (initialized) OleUninitialize();
                        completed.Set();
                    }
                }));
                thread.IsBackground = true;
                thread.Name = "PMS-MjSystem-SDK-STA";
                thread.SetApartmentState(ApartmentState.STA);
                thread.Start();
                completed.WaitOne();
            }
            if (error != null) throw error;
            return result;
        }

        private static IEnumerable<object> UploadMjSystem(
            AgentConfig config,
            AgentTask task,
            AccessTargetBuilding[] targets)
        {
            string mjSdkPath;
            if (!TryFindMjSystemSdk(config, out mjSdkPath))
                throw new FileNotFoundException("找不到 MjSystem 原生通信组件 ECardDerviceSDKMJ.dll，请确认 MjSystem 安装目录完整");

            var vendor = new MjSystemVendor(mjSdkPath);
            var output = new List<object>();
            try
            {
                using (var connection = OpenMjSystem(config.MjSystemDatabasePath))
                {
                    var cardProtocol = ResolveMjSystemCardProtocol(config.MjSystemDatabasePath);
                    foreach (var target in targets)
                    {
                        try
                        {
                            var doorId = MjSystemDoor(connection, target.buildingNo);
                            var record = ReadMjSystemUploadRecord(connection, task.wgCardNo, doorId);
                            var frame = vendor.BuildPermissionCommand(record, 1, cardProtocol);
                            string response;
                            var result = vendor.Send(
                                record.CommMode,
                                record.IpAddress,
                                record.Port,
                                frame,
                                IsMjSystemSerial(record.CommMode) ? cardProtocol : null,
                                out response);
                            if (result != 0)
                            {
                                var detail = target.buildingNo + "号楼控制器通信失败（" + record.ControllerName + " / " + record.CommMode + "）：" +
                                    DescribeMjSystemError(result, response);
                                if (detail.Contains("未收到控制器回包")) throw new TimeoutException(detail);
                                throw new InvalidOperationException(detail);
                            }
                            output.Add(new AccessControllerUploadResult
                            {
                                buildingId = target.id,
                                buildingNo = target.buildingNo,
                                accessSystem = "mjsystem",
                                status = "controller_uploaded",
                                controller = record.ControllerName + " / SN " + record.ControllerSnText,
                                door = record.DoorName,
                                protocol = "MjSystem 原生 SDK 0x9E / " + record.CommMode,
                                acknowledgement = String.IsNullOrWhiteSpace(response) ? "控制器已确认" : "控制器已确认，响应 " + Limit(response, 80)
                            });
                        }
                        catch (Exception exception)
                        {
                            output.Add(FailedResult(target, "mjsystem", exception));
                        }
                    }
                }
            }
            finally
            {
                vendor.Dispose();
            }
            return output;
        }

        private static IEnumerable<object> UploadIcCard(
            AgentConfig config,
            string password,
            AgentTask task,
            AccessTargetBuilding[] targets)
        {
            string dllPath;
            if (!TryFindWgComm(config, out dllPath))
                throw new FileNotFoundException("找不到原门禁通信组件 iCCard-WGComm.dll，请确认 iCCard 安装目录完整");

            var vendor = new WgCommVendor(dllPath);
            var output = new List<object>();
            using (var connection = Open(config.IcCardDatabasePath, password))
            {
                foreach (var target in targets)
                {
                    try
                    {
                        var doorId = IcCardDoor(connection, target.buildingNo);
                        var record = ReadIcCardUploadRecord(connection, task.wgCardNo, doorId);
                        CheckLocalController(task,record);
                        var frame = vendor.BuildOldAddFrame(record, 1);
                        string response;
                        bool noReply;
                        var result = vendor.Send(record.CommMode, record.IpAddress, record.Port, frame, out response, out noReply, FastManualCheck(task,record.CommMode));
                        if (noReply) throw new TimeoutException("未收到控制器回包");
                        if (result != 0) throw new InvalidOperationException(
                                target.buildingNo + "号楼控制器未确认接收（" + record.IpAddress + ":" + record.Port +
                                "，返回码 " + result.ToString(CultureInfo.InvariantCulture) + "）。请检查控制器供电和网络后重试");
                        output.Add(new AccessControllerUploadResult
                        {
                            buildingId = target.id,
                            buildingNo = target.buildingNo,
                            accessSystem = "iccard",
                            status = "controller_uploaded",
                            controller = record.ControllerName + " / SN " + record.ControllerSn,
                            door = record.DoorName,
                            protocol = "iCCard 0x7E / " + record.CommMode,
                            acknowledgement = String.IsNullOrWhiteSpace(response) ? "控制器已确认" : "控制器已确认，响应 " + Limit(response, 80)
                        });
                    }
                    catch (Exception exception)
                    {
                        output.Add(FailedResult(target, "iccard", exception));
                    }
                }
            }
            return output;
        }

        private static IEnumerable<object> RevokeMjSystem(AgentConfig config, AgentTask task, AccessTargetBuilding[] targets)
        {
            string sdkPath;
            if (!TryFindMjSystemSdk(config, out sdkPath))
                throw new FileNotFoundException("找不到 MjSystem 原生通信组件 ECardDerviceSDKMJ.dll，请确认 MjSystem 安装目录完整");
            var vendor = new MjSystemVendor(sdkPath);
            var output = new List<object>();
            try
            {
                using (var connection = OpenMjSystem(config.MjSystemDatabasePath))
                {
                    var cardProtocol = ResolveMjSystemCardProtocol(config.MjSystemDatabasePath);
                    foreach (var target in targets)
                    {
                        try
                        {
                            var doorId = MjSystemDoor(connection, target.buildingNo);
                            var record = ReadMjSystemUploadRecord(connection, task.wgCardNo, doorId);
                            var frame = vendor.BuildPermissionRemovalCommand(record, 1, cardProtocol);
                            string response;
                            var result = vendor.Send(record.CommMode, record.IpAddress, record.Port, frame,
                                IsMjSystemSerial(record.CommMode) ? cardProtocol : null, out response);
                            if (result != 0) throw new InvalidOperationException(
                                target.buildingNo + "号楼控制器撤销失败（" + record.ControllerName + " / " + record.CommMode + "）：" +
                                DescribeMjSystemError(result, response));
                            output.Add(RemovedResult(target, "mjsystem", record, response, "MjSystem 原生 SDK 0x9E / " + record.CommMode));
                        }
                        catch (Exception exception) { output.Add(RemoveFailedResult(target, "mjsystem", exception)); }
                    }
                }
            }
            finally { vendor.Dispose(); }
            return output;
        }

        private static IEnumerable<object> RevokeIcCard(AgentConfig config, string password, AgentTask task, AccessTargetBuilding[] targets)
        {
            string dllPath;
            if (!TryFindWgComm(config, out dllPath))
                throw new FileNotFoundException("找不到原门禁通信组件 iCCard-WGComm.dll，请确认 iCCard 安装目录完整");
            var vendor = new WgCommVendor(dllPath);
            var output = new List<object>();
            using (var connection = Open(config.IcCardDatabasePath, password))
            {
                foreach (var target in targets)
                {
                    try
                    {
                        var doorId = IcCardDoor(connection, target.buildingNo);
                        var record = ReadIcCardUploadRecord(connection, task.wgCardNo, doorId);
                        CheckLocalController(task,record);
                        var frame = vendor.BuildOldDeleteFrame(record, 1);
                        string response;
                        bool noReply;
                        var result = vendor.Send(record.CommMode, record.IpAddress, record.Port, frame, out response,out noReply,FastManualCheck(task,record.CommMode));
                        if(noReply)throw new TimeoutException("未收到控制器回包");
                        if (result != 0) throw new InvalidOperationException(
                            target.buildingNo + "号楼控制器撤销失败（" + record.IpAddress + ":" + record.Port +
                            "，返回码 " + result.ToString(CultureInfo.InvariantCulture) + "）");
                        output.Add(RemovedResult(target, "iccard", record, response, "iCCard 0x7E / " + record.CommMode));
                    }
                    catch (Exception exception) { output.Add(RemoveFailedResult(target, "iccard", exception)); }
                }
            }
            return output;
        }

        private static AccessControllerUploadResult RemovedResult(
            AccessTargetBuilding target, string accessSystem, ControllerUploadRecord record, string response, string protocol)
        {
            return new AccessControllerUploadResult
            {
                buildingId = target.id, buildingNo = target.buildingNo, accessSystem = accessSystem,
                status = "controller_removed", controller = record.ControllerName + " / SN " +
                    (String.IsNullOrWhiteSpace(record.ControllerSnText) ? record.ControllerSn.ToString(CultureInfo.InvariantCulture) : record.ControllerSnText),
                door = record.DoorName, protocol = protocol,
                acknowledgement = String.IsNullOrWhiteSpace(response) ? "控制器已确认删除" : "控制器已确认删除，响应 " + Limit(response, 80)
            };
        }

        private static AccessControllerUploadResult RemoveFailedResult(AccessTargetBuilding target, string accessSystem, Exception exception)
        {
            return new AccessControllerUploadResult
            {
                buildingId = target.id, buildingNo = target.buildingNo, accessSystem = accessSystem,
                status = "controller_remove_failed", deviceOffline=exception is TimeoutException, error = exception.Message
            };
        }

        private static ControllerUploadRecord ReadIcCardUploadRecord(OleDbConnection connection, string cardNo, int doorId)
        {
            const string sql =
                "SELECT TOP 1 P.f_CardNO,P.f_DoorNO,P.f_BeginYMD,P.f_EndYMD,P.f_ControlSegID,P.f_Password," +
                "C.f_ControllerSN,C.f_ControllerName,C.f_ComPort,C.f_IP,C.f_PORT,D.f_DoorName " +
                "FROM (v_d_Privilege AS P INNER JOIN t_b_Door AS D ON P.f_DoorID=D.f_DoorID) " +
                "INNER JOIN t_b_Controller AS C ON D.f_ControllerID=C.f_ControllerID " +
                "WHERE P.f_CardNO=? AND P.f_DoorID=?";
            foreach (var variant in IcCardNumber.QueryVariants(cardNo))
            {
                using (var command = connection.CreateCommand())
                {
                    command.CommandText = sql;
                    command.Parameters.AddWithValue("@card", variant);
                    command.Parameters.AddWithValue("@door", doorId);
                    using (var reader = command.ExecuteReader())
                    {
                        if (!reader.Read()) continue;
                        return new ControllerUploadRecord
                        {
                            CardNo = Convert.ToInt64(reader["f_CardNO"], CultureInfo.InvariantCulture),
                            DoorNo = Convert.ToInt64(reader["f_DoorNO"], CultureInfo.InvariantCulture),
                            BeginDate = Convert.ToDateTime(reader["f_BeginYMD"], CultureInfo.InvariantCulture),
                            EndDate = Convert.ToDateTime(reader["f_EndYMD"], CultureInfo.InvariantCulture),
                            ControlSegmentId = Convert.ToInt64(reader["f_ControlSegID"], CultureInfo.InvariantCulture),
                            Password = reader["f_Password"] == DBNull.Value ? 0L : Convert.ToInt64(reader["f_Password"], CultureInfo.InvariantCulture),
                            ControllerSn = Convert.ToInt64(reader["f_ControllerSN"], CultureInfo.InvariantCulture),
                            ControllerName = Convert.ToString(reader["f_ControllerName"], CultureInfo.InvariantCulture),
                            CommMode = Convert.ToString(reader["f_ComPort"], CultureInfo.InvariantCulture).Trim().ToUpperInvariant(),
                            IpAddress = Convert.ToString(reader["f_IP"], CultureInfo.InvariantCulture),
                            Port = reader["f_PORT"] == DBNull.Value ? 0 : Convert.ToInt32(reader["f_PORT"], CultureInfo.InvariantCulture),
                            DoorName = Convert.ToString(reader["f_DoorName"], CultureInfo.InvariantCulture)
                        };
                    }
                }
            }
            throw new InvalidOperationException("iCCard 数据库中找不到刚写入的卡号和门权限，已停止控制器下发");
        }

        private static ControllerUploadRecord ReadIcCardDoorRecord(OleDbConnection connection, int doorId)
        {
            const string sql =
                "SELECT TOP 1 D.f_DoorNO,D.f_DoorName,D.f_DoorDelay," +
                "C.f_ControllerSN,C.f_ControllerName,C.f_ComPort,C.f_IP,C.f_PORT " +
                "FROM t_b_Door AS D INNER JOIN t_b_Controller AS C ON D.f_ControllerID=C.f_ControllerID " +
                "WHERE D.f_DoorID=?";
            using (var command = connection.CreateCommand())
            {
                command.CommandText = sql;
                command.Parameters.AddWithValue("@door", doorId);
                using (var reader = command.ExecuteReader())
                {
                    if (!reader.Read()) throw new InvalidOperationException("iCCard 数据库中找不到选中的实体门");
                    return new ControllerUploadRecord
                    {
                        DoorNo = Convert.ToInt64(reader["f_DoorNO"], CultureInfo.InvariantCulture),
                        DoorDelay = reader["f_DoorDelay"] == DBNull.Value ? 5L : Convert.ToInt64(reader["f_DoorDelay"], CultureInfo.InvariantCulture),
                        ControllerSn = Convert.ToInt64(reader["f_ControllerSN"], CultureInfo.InvariantCulture),
                        ControllerName = Convert.ToString(reader["f_ControllerName"], CultureInfo.InvariantCulture),
                        CommMode = Convert.ToString(reader["f_ComPort"], CultureInfo.InvariantCulture).Trim().ToUpperInvariant(),
                        IpAddress = Convert.ToString(reader["f_IP"], CultureInfo.InvariantCulture),
                        Port = reader["f_PORT"] == DBNull.Value ? 0 : Convert.ToInt32(reader["f_PORT"], CultureInfo.InvariantCulture),
                        DoorName = Convert.ToString(reader["f_DoorName"], CultureInfo.InvariantCulture)
                    };
                }
            }
        }

        private static ControllerUploadRecord ReadMjSystemUploadRecord(OleDbConnection connection, string cardNo, string doorId)
        {
            const string permissionSql =
                "SELECT TOP 1 P.cCardNo,P.cDoorId,P.cTimeId,E.vDoorPassword,E.dBeginDate,E.dEndDate,E.vEmp_id,E.vEmp_name " +
                "FROM MJ_MacPower AS P INNER JOIN Employee AS E ON P.cCardNo=E.vCardNo " +
                "WHERE P.cCardNo=? AND P.cDoorId=?";
            string controllerId;
            ControllerUploadRecord record;
            using (var command = connection.CreateCommand())
            {
                command.CommandText = permissionSql;
                command.Parameters.AddWithValue("@card", cardNo);
                command.Parameters.AddWithValue("@door", doorId);
                using (var reader = command.ExecuteReader())
                {
                    if (!reader.Read())
                        throw new InvalidOperationException("MjSystem 数据库中找不到刚写入的卡号和门权限，已停止控制器下发");
                    var separator = doorId.LastIndexOf('-');
                    if (separator <= 0 || separator >= doorId.Length - 1)
                        throw new InvalidOperationException("MjSystem 门编号格式无法识别：" + doorId);
                    controllerId = doorId.Substring(0, separator);
                    record = new ControllerUploadRecord
                    {
                        CardNo = Convert.ToInt64(reader["cCardNo"], CultureInfo.InvariantCulture),
                        DoorNo = Convert.ToInt64(doorId.Substring(separator + 1), CultureInfo.InvariantCulture),
                        BeginDate = Convert.ToDateTime(reader["dBeginDate"], CultureInfo.InvariantCulture),
                        EndDate = Convert.ToDateTime(reader["dEndDate"], CultureInfo.InvariantCulture),
                        ControlSegmentId = Convert.ToInt64(reader["cTimeId"], CultureInfo.InvariantCulture),
                        Password = reader["vDoorPassword"] == DBNull.Value || String.IsNullOrWhiteSpace(Convert.ToString(reader["vDoorPassword"]))
                            ? 0L : Convert.ToInt64(reader["vDoorPassword"], CultureInfo.InvariantCulture),
                        DoorPasswordText = reader["vDoorPassword"] == DBNull.Value
                            ? "" : Convert.ToString(reader["vDoorPassword"], CultureInfo.InvariantCulture),
                        EmployeeId = Convert.ToString(reader["vEmp_id"], CultureInfo.InvariantCulture),
                        EmployeeName = Convert.ToString(reader["vEmp_name"], CultureInfo.InvariantCulture),
                        DoorName = doorId,
                        ControllerName = controllerId
                    };
                }
            }

            using (var command = connection.CreateCommand())
            {
                command.CommandText = "SELECT TOP 1 cMacSn,vConnType,vIp,vCom FROM MJ_MacInfo WHERE cMacId=?";
                command.Parameters.AddWithValue("@controller", controllerId);
                using (var reader = command.ExecuteReader())
                {
                    if (!reader.Read())
                        throw new InvalidOperationException("MjSystem 找不到门 " + doorId + " 对应的控制器配置");
                    record.ControllerSnText = Convert.ToString(reader["cMacSn"], CultureInfo.InvariantCulture).Trim();
                    record.ControllerSn = Convert.ToInt64(record.ControllerSnText, CultureInfo.InvariantCulture);
                    var com = Convert.ToString(reader["vCom"], CultureInfo.InvariantCulture);
                    var ip = Convert.ToString(reader["vIp"], CultureInfo.InvariantCulture);
                    record.CommMode = !String.IsNullOrWhiteSpace(com) ? com : "IP";
                    record.IpAddress = ip ?? "";
                    record.Port = 60000;
                }
            }
            return record;
        }

        private static ControllerUploadRecord ReadMjSystemDoorRecord(OleDbConnection connection, string doorId)
        {
            const string sql =
                "SELECT TOP 1 D.cDoorId,D.vDoorName,M.cMacId,M.cMacSn,M.vConnType,M.vIp,M.vCom " +
                "FROM MJ_DoorInfo AS D INNER JOIN MJ_MacInfo AS M ON D.cMacId=M.cMacId WHERE D.cDoorId=?";
            using (var command = connection.CreateCommand())
            {
                command.CommandText = sql;
                command.Parameters.AddWithValue("@door", doorId);
                using (var reader = command.ExecuteReader())
                {
                    if (!reader.Read()) throw new InvalidOperationException("MjSystem 找不到实体门 " + doorId + " 对应的控制器");
                    var separator = doorId.LastIndexOf('-');
                    if (separator <= 0 || separator >= doorId.Length - 1)
                        throw new InvalidOperationException("MjSystem 门编号格式无法识别：" + doorId);
                    var serial = Convert.ToString(reader["cMacSn"], CultureInfo.InvariantCulture).Trim();
                    var com = Convert.ToString(reader["vCom"], CultureInfo.InvariantCulture);
                    return new ControllerUploadRecord
                    {
                        ControllerSnText = NormalizeMjSystemControllerSerial(serial),
                        ControllerSn = Convert.ToInt64(serial, CultureInfo.InvariantCulture),
                        ControllerName = Convert.ToString(reader["cMacId"], CultureInfo.InvariantCulture),
                        DoorNo = Convert.ToInt64(doorId.Substring(separator + 1), CultureInfo.InvariantCulture),
                        DoorName = Convert.ToString(reader["vDoorName"], CultureInfo.InvariantCulture),
                        CommMode = !String.IsNullOrWhiteSpace(com) ? com : "IP",
                        IpAddress = Convert.ToString(reader["vIp"], CultureInfo.InvariantCulture) ?? "",
                        Port = 60000
                    };
                }
            }
        }

        private static OleDbConnection Open(string path, string password)
        {
            return AccessOleDb.Open(path, password, "iCCard");
        }

        private static OleDbConnection OpenMjSystem(string path)
        {
            return AccessOleDb.Open(path, null, "MjSystem");
        }

        private static bool TryFindWgComm(AgentConfig config, out string path)
        {
            var candidates = new List<string>();
            if (config != null && !String.IsNullOrWhiteSpace(config.IcCardDatabasePath))
            {
                var databaseDirectory = Path.GetDirectoryName(config.IcCardDatabasePath);
                if (!String.IsNullOrWhiteSpace(databaseDirectory))
                {
                    candidates.Add(Path.Combine(databaseDirectory, "iCCard-WGComm.dll"));
                    var marker = "\\AppData\\Local\\VirtualStore\\";
                    var markerIndex = databaseDirectory.IndexOf(marker, StringComparison.OrdinalIgnoreCase);
                    if (markerIndex >= 0)
                    {
                        var relative = databaseDirectory.Substring(markerIndex + marker.Length);
                        var installDirectory = relative;
                        var databaseMarker = "\\Database";
                        var databaseIndex = installDirectory.IndexOf(databaseMarker, StringComparison.OrdinalIgnoreCase);
                        if (databaseIndex >= 0) installDirectory = installDirectory.Substring(0, databaseIndex);
                        candidates.Add(Path.Combine("C:\\", installDirectory, "iCCard-WGComm.dll"));
                    }
                }
            }
            candidates.Add(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "iCCard-WGComm.dll"));
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "iCCard", "iCCard-WGComm.dll"));

            path = candidates.FirstOrDefault(File.Exists);
            return path != null;
        }

        private static bool TryFindMjSystemSdk(AgentConfig config, out string path)
        {
            var candidates = new List<string>();
            if (config != null && !String.IsNullOrWhiteSpace(config.MjSystemDatabasePath))
            {
                var databaseDirectory = Path.GetDirectoryName(config.MjSystemDatabasePath);
                if (!String.IsNullOrWhiteSpace(databaseDirectory))
                {
                    candidates.Add(Path.GetFullPath(Path.Combine(databaseDirectory, "..", "..", "ECardDerviceSDKMJ.dll")));
                    var marker = "\\AppData\\Local\\VirtualStore\\";
                    var markerIndex = databaseDirectory.IndexOf(marker, StringComparison.OrdinalIgnoreCase);
                    if (markerIndex >= 0)
                    {
                        var relative = databaseDirectory.Substring(markerIndex + marker.Length);
                        var databaseIndex = relative.IndexOf("\\Database", StringComparison.OrdinalIgnoreCase);
                        if (databaseIndex >= 0) relative = relative.Substring(0, databaseIndex);
                        candidates.Add(Path.Combine("C:\\", relative, "ECardDerviceSDKMJ.dll"));
                    }
                }
            }
            candidates.Add(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ECardDerviceSDKMJ.dll"));
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "MjSystem", "ECardDerviceSDKMJ.dll"));
            path = candidates.FirstOrDefault(File.Exists);
            return path != null;
        }

        internal static string ResolveMjSystemCardProtocol(string databasePath)
        {
            if (String.IsNullOrWhiteSpace(databasePath))
                throw new InvalidOperationException("MjSystem 数据库路径为空，无法读取卡片协议");

            var databaseDirectory = Path.GetDirectoryName(databasePath);
            var language = databaseDirectory == null ? "ChineseSimple" : new DirectoryInfo(databaseDirectory).Name;
            var databaseRoot = databaseDirectory == null ? null : Directory.GetParent(databaseDirectory);
            var installRoot = databaseRoot == null ? null : databaseRoot.Parent;
            var candidates = new List<string>();
            if (installRoot != null)
                candidates.Add(Path.Combine(installRoot.FullName, "Ini", language, "dbconnect.ini"));

            var virtualStoreMarker = "\\AppData\\Local\\VirtualStore\\";
            var markerIndex = databasePath.IndexOf(virtualStoreMarker, StringComparison.OrdinalIgnoreCase);
            if (markerIndex >= 0 && installRoot != null)
            {
                var relativeInstall = installRoot.FullName.Substring(markerIndex + virtualStoreMarker.Length);
                candidates.Add(Path.Combine("C:\\", relativeInstall, "Ini", language, "dbconnect.ini"));
            }

            foreach (var candidate in candidates.Distinct(StringComparer.OrdinalIgnoreCase))
            {
                if (!File.Exists(candidate)) continue;
                var inSendKey = false;
                foreach (var rawLine in File.ReadAllLines(candidate))
                {
                    var line = (rawLine ?? "").Trim();
                    if (line.StartsWith("[", StringComparison.Ordinal) && line.EndsWith("]", StringComparison.Ordinal))
                    {
                        inSendKey = String.Equals(line, "[SendKey]", StringComparison.OrdinalIgnoreCase);
                        continue;
                    }
                    if (!inSendKey) continue;
                    var separator = line.IndexOf('=');
                    if (separator <= 0 || !String.Equals(line.Substring(0, separator).Trim(), "SendKey", StringComparison.OrdinalIgnoreCase))
                        continue;
                    var value = line.Substring(separator + 1).Trim();
                    if (value == "0" || value == "1") return value;
                    throw new InvalidOperationException("MjSystem 卡片协议配置无效：" + value + "（" + candidate + "）");
                }
            }

            throw new FileNotFoundException(
                "未找到 MjSystem 卡片协议配置 [SendKey] SendKey，无法安全选择 WG26/WG34 下发协议",
                candidates.FirstOrDefault() ?? databasePath);
        }

        internal static string MjSystemSerialSendMethodForTest()
        {
            return MjSystemSerialSendMethod;
        }

        private static bool IsMjSystemSerial(string commMode)
        {
            return (commMode ?? "").StartsWith("COM", StringComparison.OrdinalIgnoreCase);
        }

        private static string NormalizeBuilding(string value)
        {
            var trimmed = (value ?? "").TrimStart('0');
            return trimmed.Length == 0 ? "0" : trimmed;
        }

        internal static string NormalizeMjSystemControllerSerial(string controllerSn)
        {
            controllerSn = (controllerSn ?? "").Trim();
            long parsed;
            if (controllerSn.Length == 0 || controllerSn.Length > 9 ||
                !Int64.TryParse(controllerSn, NumberStyles.None, CultureInfo.InvariantCulture, out parsed))
                throw new InvalidOperationException("MjSystem 控制器序列号格式无效：" + controllerSn);
            return controllerSn;
        }

        internal static object[] BuildMjSystemPermissionArguments(
            string controllerSn,
            string employeeId,
            long cardNo,
            int sequence,
            DateTime beginDate,
            DateTime endDate,
            long controlSegmentId,
            string doorPassword,
            string employeeName,
            string cardProtocol)
        {
            if (cardProtocol != "0" && cardProtocol != "1")
                throw new InvalidOperationException("MjSystem 卡片协议必须是旧管理软件配置的 0 或 1");
            if (sequence <= 0) throw new InvalidOperationException("MjSystem 下发序号必须大于 0");

            var arguments = new object[48];
            for (var index = 0; index < arguments.Length; index++) arguments[index] = "";
            arguments[0] = "1D";
            arguments[1] = NormalizeMjSystemControllerSerial(controllerSn);
            arguments[2] = employeeId ?? "";
            arguments[3] = cardNo.ToString(CultureInfo.InvariantCulture);
            arguments[4] = sequence.ToString(CultureInfo.InvariantCulture);
            arguments[5] = beginDate.ToString("yyyy/M/d H:mm:ss", CultureInfo.InvariantCulture);
            arguments[6] = endDate.ToString("yyyy/M/d H:mm:ss", CultureInfo.InvariantCulture);
            arguments[7] = controlSegmentId.ToString(CultureInfo.InvariantCulture);
            arguments[8] = String.IsNullOrWhiteSpace(doorPassword) ? "000000" : doorPassword.Trim();
            arguments[9] = employeeName ?? "";
            arguments[10] = cardProtocol;
            return arguments;
        }

        internal static object[] BuildMjSystemPermissionRemovalArguments(
            string controllerSn,
            string employeeId,
            long cardNo,
            int sequence,
            DateTime beginDate,
            DateTime endDate,
            long controlSegmentId,
            string doorPassword,
            string employeeName,
            string cardProtocol)
        {
            var arguments = BuildMjSystemPermissionArguments(
                controllerSn, employeeId, cardNo, sequence, beginDate, endDate,
                controlSegmentId, doorPassword, employeeName, cardProtocol);
            // IISSystem 4.02.1307 的 frmMacPower.DelePower 使用 1E，并在成功后删除 MJ_MacPower。
            arguments[0] = "1E";
            return arguments;
        }

        internal static void ValidateMjSystemPermissionRemovalCommand(string command)
        {
            var normalized = (command ?? "").Trim();
            // ECardDerviceSDKMJ 2.07.0003 返回：9E01 + 两字节控制器序列号 + 功能码。
            if (normalized.Length < 12 || !normalized.StartsWith("9E01", StringComparison.OrdinalIgnoreCase) ||
                !String.Equals(normalized.Substring(8, 2), "1E", StringComparison.OrdinalIgnoreCase) ||
                !normalized.EndsWith("9D", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("MjSystem 原生 SDK 返回的不是 1E 撤销权限命令，本次未发送");
        }

        private static string MjSystemDoor(OleDbConnection connection, string buildingNo)
        {
            var normalized = NormalizeBuilding(buildingNo);
            var matches = new List<string>();
            const string sql =
                "SELECT D.cDoorId,D.vDoorName,M.vExposition " +
                "FROM MJ_DoorInfo AS D LEFT JOIN MJ_MacInfo AS M ON D.cMacId=M.cMacId";
            using (var command = connection.CreateCommand())
            {
                command.CommandText = sql;
                using (var reader = command.ExecuteReader())
                {
                    while (reader.Read())
                    {
                        var doorId = Convert.ToString(reader["cDoorId"], CultureInfo.InvariantCulture);
                        var doorName = Convert.ToString(reader["vDoorName"], CultureInfo.InvariantCulture);
                        var controller = Convert.ToString(reader["vExposition"], CultureInfo.InvariantCulture);
                        if (NormalizeBuilding(AccessGatewayDatabase.ExtractBuildingNo(doorName, controller)) == normalized)
                            matches.Add(doorId);
                    }
                }
            }
            var doors = matches.Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
            return RequireSingleMjSystemDoor(buildingNo, doors);
        }

        private static int IcCardDoor(OleDbConnection connection, string buildingNo)
        {
            return AccessGatewayDatabase.IcCardDoors(connection, null, buildingNo).Single();
        }

        private static AccessControllerUploadResult FailedResult(AccessTargetBuilding target, string accessSystem, Exception exception)
        {
            return new AccessControllerUploadResult
            {
                buildingId = target.id,
                buildingNo = target.buildingNo,
                accessSystem = accessSystem,
                status = "controller_failed",
                deviceOffline = exception is TimeoutException,
                error = exception.Message
            };
        }

        internal static string RequireSingleMjSystemDoor(string buildingNo, string[] doors)
        {
            var unique = (doors ?? new string[0]).Where(item => !String.IsNullOrWhiteSpace(item))
                .Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
            if (unique.Length != 1)
                throw new InvalidOperationException(buildingNo + "号楼在 MjSystem 未找到可唯一识别的实体门，请先核对门名称");
            return unique[0];
        }

        internal static bool HasFailures(object[] results)
        {
            return (results ?? new object[0]).OfType<AccessControllerUploadResult>()
                .Any(item => !String.Equals(item.status, "controller_uploaded", StringComparison.OrdinalIgnoreCase));
        }

        internal static bool HasRemovalFailures(AccessTargetBuilding[] targets, object[] results)
        {
            var rows = (results ?? new object[0]).OfType<AccessControllerUploadResult>().ToArray();
            return (targets ?? new AccessTargetBuilding[0]).Any(target => !rows.Any(item =>
                item.buildingId == target.id &&
                String.Equals(item.status, "controller_removed", StringComparison.OrdinalIgnoreCase)));
        }

        internal static string FailureMessage(object[] results)
        {
            var failures = (results ?? new object[0]).OfType<AccessControllerUploadResult>()
                .Where(item => !String.Equals(item.status, "controller_uploaded", StringComparison.OrdinalIgnoreCase))
                .Select(item => item.buildingNo + "号楼：" + (String.IsNullOrWhiteSpace(item.error) ? "控制器下发失败" : item.error))
                .ToArray();
            return failures.Length == 0 ? null : String.Join("；", failures);
        }

        internal static string IssuanceFailureMessage(object[] results)
        {
            return String.Join("；", results.OfType<AccessControllerUploadResult>()
                .Where(row => row.status != "controller_uploaded")
                .Select(row => row.buildingNo + "号楼：" + (!row.accessDatabaseWritten
                    ? "添加到二期门禁系统失败。" + row.error
                    : row.deviceOffline
                        ? "设备离线，已添加到二期门禁系统，请人工下发权限"
                        : "已添加到二期门禁系统，楼栋权限下发失败。" + row.error)).ToArray());
        }

        internal static string RemovalFailureMessage(AccessTargetBuilding[] targets, object[] results)
        {
            var rows = (results ?? new object[0]).OfType<AccessControllerUploadResult>().ToArray();
            var failures = rows
                .Where(item => !String.Equals(item.status, "controller_removed", StringComparison.OrdinalIgnoreCase))
                .Select(item => item.buildingNo + "号楼：" + (String.IsNullOrWhiteSpace(item.error) ? "控制器撤销失败" : item.error))
                .Concat((targets ?? new AccessTargetBuilding[0])
                    .Where(target => !rows.Any(item => item.buildingId == target.id))
                    .Select(target => target.buildingNo + "号楼：网关未返回撤销结果"))
                .Distinct().ToArray();
            return failures.Length == 0 ? null : String.Join("；", failures);
        }

        private static string Limit(string value, int length)
        {
            value = value ?? "";
            return value.Length <= length ? value : value.Substring(0, length);
        }

        private sealed class ControllerUploadRecord
        {
            public long CardNo;
            public long DoorNo;
            public long DoorDelay;
            public DateTime BeginDate;
            public DateTime EndDate;
            public long ControlSegmentId;
            public long Password;
            public string DoorPasswordText;
            public string EmployeeId;
            public string EmployeeName;
            public long ControllerSn;
            public string ControllerSnText;
            public string ControllerName;
            public string CommMode;
            public string IpAddress;
            public int Port;
            public string DoorName;
        }

        private sealed class MjSystemVendor : IDisposable
        {
            private static readonly Guid ClassId = new Guid("DB4500C7-1C60-4D2D-923D-357841086053");
            private static readonly Guid ClassFactoryId = new Guid("00000001-0000-0000-C000-000000000046");
            private static readonly Guid DispatchId = new Guid("00020400-0000-0000-C000-000000000046");
            private IntPtr _module;
            private object _instance;

            public MjSystemVendor(string dllPath)
            {
                if (Thread.CurrentThread.GetApartmentState() != ApartmentState.STA)
                    throw new InvalidOperationException("MjSystem 原生 SDK 必须在 STA/OLE 线程中运行");
                _module = LoadLibrary(dllPath);
                if (_module == IntPtr.Zero)
                    throw new InvalidOperationException("无法加载 MjSystem 原生通信组件，Windows 错误 " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture));
                var address = GetProcAddress(_module, "DllGetClassObject");
                if (address == IntPtr.Zero) throw new InvalidOperationException("MjSystem 原生通信组件缺少 DllGetClassObject");
                var getClassObject = (DllGetClassObjectDelegate)Marshal.GetDelegateForFunctionPointer(address, typeof(DllGetClassObjectDelegate));
                IntPtr factoryPointer;
                var classId = ClassId;
                var factoryId = ClassFactoryId;
                Marshal.ThrowExceptionForHR(getClassObject(ref classId, ref factoryId, out factoryPointer));
                IClassFactory factory = null;
                try
                {
                    factory = (IClassFactory)Marshal.GetObjectForIUnknown(factoryPointer);
                    IntPtr instancePointer;
                    var dispatchId = DispatchId;
                    Marshal.ThrowExceptionForHR(factory.CreateInstance(IntPtr.Zero, ref dispatchId, out instancePointer));
                    try { _instance = Marshal.GetObjectForIUnknown(instancePointer); }
                    finally { Marshal.Release(instancePointer); }
                }
                finally
                {
                    Marshal.Release(factoryPointer);
                    if (factory != null && Marshal.IsComObject(factory)) Marshal.ReleaseComObject(factory);
                }
            }

            public string BuildPermissionCommand(ControllerUploadRecord record, int sequence, string cardProtocol)
            {
                if (record == null) throw new ArgumentNullException("record");
                var arguments = BuildMjSystemPermissionArguments(
                    record.ControllerSnText,
                    record.EmployeeId,
                    record.CardNo,
                    sequence,
                    record.BeginDate,
                    record.EndDate,
                    record.ControlSegmentId,
                    record.DoorPasswordText,
                    record.EmployeeName,
                    cardProtocol);
                // 原 IISSystem.exe 为 1D（新增权限）直接调用该 SDK 方法，其返回值已是完整 0x9E 指令。
                // 不得再把返回值交给 CreatCmd 二次包装。
                var result = Convert.ToString(InvokeAllInOutStrings("CreateBstrFuncData", arguments), CultureInfo.InvariantCulture);
                if (String.IsNullOrWhiteSpace(result))
                    throw new InvalidOperationException("MjSystem 原生 SDK 未能生成控制器命令（错误码 " + ErrorCode().ToString(CultureInfo.InvariantCulture) + "）");
                return result;
            }

            public string BuildPermissionRemovalCommand(ControllerUploadRecord record, int sequence, string cardProtocol)
            {
                if (record == null) throw new ArgumentNullException("record");
                var arguments = BuildMjSystemPermissionRemovalArguments(
                    record.ControllerSnText, record.EmployeeId, record.CardNo, sequence,
                    record.BeginDate, record.EndDate, record.ControlSegmentId,
                    record.DoorPasswordText, record.EmployeeName, cardProtocol);
                var result = Convert.ToString(InvokeAllInOutStrings("CreateBstrFuncData", arguments), CultureInfo.InvariantCulture);
                if (String.IsNullOrWhiteSpace(result))
                    throw new InvalidOperationException("MjSystem 原生 SDK 未能生成撤销权限命令（错误码 " + ErrorCode().ToString(CultureInfo.InvariantCulture) + "）");
                ValidateMjSystemPermissionRemovalCommand(result);
                return result;
            }

            public string BuildRemoteOpenCommand(ControllerUploadRecord record)
            {
                if (record == null) throw new ArgumentNullException("record");
                var arguments = BuildMjSystemRemoteOpenArguments(record.ControllerSnText, record.DoorNo);
                var result = Convert.ToString(InvokeAllInOutStrings("CreateBstrFuncData", arguments), CultureInfo.InvariantCulture);
                if (String.IsNullOrWhiteSpace(result))
                    throw new InvalidOperationException("MjSystem 原生 SDK 未能生成远程开门命令（错误码 " + ErrorCode().ToString(CultureInfo.InvariantCulture) + "）");
                ValidateMjSystemRemoteOpenCommand(result);
                return result;
            }

            public long SendDoorCommand(string commMode, string ipAddress, int port, string frame, out string response)
            {
                try
                {
                    object[] arguments;
                    string methodReturn;
                    if (IsMjSystemSerial(commMode))
                    {
                        short comPort;
                        if (!Int16.TryParse(commMode.Substring(3), NumberStyles.None, CultureInfo.InvariantCulture, out comPort) || comPort <= 0)
                            throw new InvalidOperationException("MjSystem 串口配置无法识别：" + commMode);
                        // IISSystem 的设备操作使用通用串口方法；卡片协议专用的 34/26 方法只用于权限数据。
                        arguments = new object[] { comPort, frame };
                        methodReturn = Convert.ToString(InvokeWithInOutStrings("GetAndSendInfo", arguments, 1), CultureInfo.InvariantCulture);
                    }
                    else
                    {
                        arguments = new object[] { ipAddress ?? "", port, frame };
                        methodReturn = Convert.ToString(InvokeWithInOutStrings("GetAndSendTcpData", arguments, 2), CultureInfo.InvariantCulture);
                    }
                    var inOutValue = Convert.ToString(
                        IsMjSystemSerial(commMode) ? arguments[1] : arguments[2],
                        CultureInfo.InvariantCulture);
                    var sendError = ErrorCode();
                    response = SelectMjSystemControllerResponse(frame, methodReturn, inOutValue);
                    if (!String.IsNullOrWhiteSpace(response))
                    {
                        var validation = new object[] { response };
                        if (Convert.ToBoolean(InvokeWithInOutStrings("ThenCommandVail", validation, 0), CultureInfo.InvariantCulture))
                            return 0L;
                    }
                    response = DescribeMjSystemSdkExchange(frame, methodReturn, inOutValue);
                    return sendError == 0 ? ErrorCodeOrFallback() : sendError;
                }
                finally
                {
                    try { Invoke("CloseComm", new object[0]); }
                    catch { }
                }
            }

            public long Send(string commMode, string ipAddress, int port, string frame, string cardProtocol, out string response)
            {
                try
                {
                    object[] arguments;
                    string methodReturn;
                    if (IsMjSystemSerial(commMode))
                    {
                        short comPort;
                        if (!Int16.TryParse(commMode.Substring(3), NumberStyles.None, CultureInfo.InvariantCulture, out comPort) || comPort <= 0)
                            throw new InvalidOperationException("MjSystem 串口配置无法识别：" + commMode);
                        if (cardProtocol != "0" && cardProtocol != "1")
                            throw new InvalidOperationException("MjSystem 卡片协议必须是旧管理软件配置的 0 或 1");
                        arguments = new object[] { comPort, frame, cardProtocol };
                        methodReturn = Convert.ToString(InvokeWithInOutStrings(MjSystemSerialSendMethod, arguments, 1, 2), CultureInfo.InvariantCulture);
                    }
                    else
                    {
                        arguments = new object[] { ipAddress ?? "", port, frame };
                        methodReturn = Convert.ToString(InvokeWithInOutStrings("GetAndSendTcpData", arguments, 2), CultureInfo.InvariantCulture);
                    }
                    var inOutValue = Convert.ToString(
                        IsMjSystemSerial(commMode) ? arguments[1] : arguments[2],
                        CultureInfo.InvariantCulture);
                    var sendError = ErrorCode();
                    response = SelectMjSystemControllerResponse(frame, methodReturn, inOutValue);
                    if (!String.IsNullOrWhiteSpace(response))
                    {
                        var validation = new object[] { response };
                        if (Convert.ToBoolean(InvokeWithInOutStrings("ThenCommandVail", validation, 0), CultureInfo.InvariantCulture))
                            return 0L;
                    }

                    response = DescribeMjSystemSdkExchange(frame, methodReturn, inOutValue);
                    return sendError == 0 ? ErrorCodeOrFallback() : sendError;
                }
                finally
                {
                    try { Invoke("CloseComm", new object[0]); }
                    catch { }
                }
            }

            private int ErrorCode()
            {
                return Convert.ToInt32(_instance.GetType().InvokeMember("ErrCode",
                    BindingFlags.GetProperty | BindingFlags.Instance | BindingFlags.Public,
                    null, _instance, new object[0], CultureInfo.InvariantCulture), CultureInfo.InvariantCulture);
            }

            private long ErrorCodeOrFallback()
            {
                var error = ErrorCode();
                return error == 0 ? -1L : error;
            }

            private object Invoke(string name, object[] arguments)
            {
                return _instance.GetType().InvokeMember(name,
                    BindingFlags.InvokeMethod | BindingFlags.Instance | BindingFlags.Public,
                    null, _instance, arguments, CultureInfo.InvariantCulture);
            }

            private object InvokeWithInOutStrings(string name, object[] arguments, params int[] inOutIndices)
            {
                var modifier = new ParameterModifier(arguments.Length);
                foreach (var inOutIndex in inOutIndices) modifier[inOutIndex] = true;
                return _instance.GetType().InvokeMember(name,
                    BindingFlags.InvokeMethod | BindingFlags.Instance | BindingFlags.Public,
                    null, _instance, arguments, new[] { modifier }, CultureInfo.InvariantCulture, null);
            }

            private object InvokeAllInOutStrings(string name, object[] arguments)
            {
                var modifier = new ParameterModifier(arguments.Length);
                for (var index = 0; index < arguments.Length; index++) modifier[index] = true;
                return _instance.GetType().InvokeMember(name,
                    BindingFlags.InvokeMethod | BindingFlags.Instance | BindingFlags.Public,
                    null, _instance, arguments, new[] { modifier }, CultureInfo.InvariantCulture, null);
            }

            public void Dispose()
            {
                if (_instance != null && Marshal.IsComObject(_instance)) Marshal.FinalReleaseComObject(_instance);
                _instance = null;
                if (_module != IntPtr.Zero) FreeLibrary(_module);
                _module = IntPtr.Zero;
            }

            [ComImport, Guid("00000001-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
            private interface IClassFactory
            {
                [PreserveSig]
                int CreateInstance(IntPtr outer, ref Guid interfaceId, out IntPtr instance);
                [PreserveSig]
                int LockServer(bool shouldLock);
            }

            [UnmanagedFunctionPointer(CallingConvention.StdCall)]
            private delegate int DllGetClassObjectDelegate(ref Guid classId, ref Guid interfaceId, out IntPtr instance);

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            private static extern IntPtr LoadLibrary(string path);
            [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
            private static extern IntPtr GetProcAddress(IntPtr module, string name);
            [DllImport("kernel32.dll")]
            private static extern bool FreeLibrary(IntPtr module);

        }

        [DllImport("ole32.dll")]
        private static extern int OleInitialize(IntPtr reserved);

        [DllImport("ole32.dll")]
        private static extern void OleUninitialize();

        internal static string DescribeMjSystemError(long errorCode, string response)
        {
            var detail = errorCode == 2
                ? "原生 SDK 未确认本次通信（错误码 2）。该错误不能单独证明 COM1 被占用；请根据后面的 SDK 调用返回和控制器回包继续排查"
                : "原生 SDK 错误码 " + errorCode.ToString(CultureInfo.InvariantCulture);
            if (!String.IsNullOrWhiteSpace(response)) detail += "；" + Limit(response, 180);
            return detail;
        }

        internal static string SelectMjSystemControllerResponse(string request, string methodReturn, string inOutValue)
        {
            request = (request ?? "").Trim();
            methodReturn = (methodReturn ?? "").Trim();
            inOutValue = (inOutValue ?? "").Trim();
            if (inOutValue.Length > 0 && !String.Equals(inOutValue, request, StringComparison.OrdinalIgnoreCase))
                return inOutValue;
            if (methodReturn.Length > 0 && !String.Equals(methodReturn, request, StringComparison.OrdinalIgnoreCase))
                return methodReturn;
            return "";
        }

        internal static string DescribeMjSystemSdkExchange(string request, string methodReturn, string inOutValue)
        {
            request = (request ?? "").Trim();
            methodReturn = (methodReturn ?? "").Trim();
            inOutValue = (inOutValue ?? "").Trim();
            var returned = methodReturn.Length == 0 ? "空" :
                (String.Equals(methodReturn, request, StringComparison.OrdinalIgnoreCase) ? "与发送命令相同" : Limit(methodReturn, 80));
            var reply = inOutValue.Length == 0 ? "空" :
                (String.Equals(inOutValue, request, StringComparison.OrdinalIgnoreCase) ? "仍为发送命令（未收到控制器回包）" : Limit(inOutValue, 80));
            return "SDK 调用返回 " + returned + "；控制器回包 " + reply;
        }

        private sealed class WgCommVendor
        {
            private readonly Type _toolsType;
            private readonly Type _operateType;

            public WgCommVendor(string dllPath)
            {
                var assembly = Assembly.LoadFrom(dllPath);
                _toolsType = assembly.GetType("WgiCCard.wgTools", true);
                _operateType = assembly.GetType("WgiCCard.wgCommOperate", true);
            }

            public string BuildOldAddFrame(ControllerUploadRecord record, int sequence)
            {
                if (record.ControllerSn < 0 || record.ControllerSn > 65535)
                    throw new InvalidOperationException("控制器序列号超出旧版协议范围");

                var serialHex = record.ControllerSn.ToString("X4", CultureInfo.InvariantCulture);
                var body = serialHex.Substring(2, 2) + serialHex.Substring(0, 2) + BuildOldAddFunction(record, sequence);
                body += Convert.ToString(CallTool("_checkSum", body), CultureInfo.InvariantCulture);
                return "7E" + body + "0D";
            }

            public string BuildOldControllerFrame(long controllerSn, string function)
            {
                if (controllerSn < 0 || controllerSn > 65535)
                    throw new InvalidOperationException("控制器序列号超出旧版协议范围");
                var serialHex = controllerSn.ToString("X4", CultureInfo.InvariantCulture);
                var body = serialHex.Substring(2, 2) + serialHex.Substring(0, 2) + (function ?? "");
                body = body.PadRight(60, '0');
                body += Convert.ToString(CallTool("_checkSum", body), CultureInfo.InvariantCulture);
                return "7E" + body + "0D";
            }

            public string BuildOldAddFunction(ControllerUploadRecord record, int sequence)
            {
                if (!Convert.ToBoolean(CallTool("isValidWg26Card", record.CardNo), CultureInfo.InvariantCulture))
                    throw new InvalidOperationException("WG 卡号不符合原门禁控制器规则");
                var body = "0711";
                body += Convert.ToString(CallTool("intToStr4", sequence), CultureInfo.InvariantCulture);
                body += Convert.ToString(CallTool("intToStr4", Convert.ToInt32(record.CardNo % 100000)), CultureInfo.InvariantCulture);
                body += Convert.ToString(CallTool("bytToStr", record.CardNo / 100000), CultureInfo.InvariantCulture);
                body += Convert.ToString(CallTool("bytToStr", record.DoorNo), CultureInfo.InvariantCulture);
                body += WgDate(record.BeginDate);
                body += WgDate(record.EndDate);
                body += Convert.ToString(CallTool("bytToStr", record.ControlSegmentId), CultureInfo.InvariantCulture);
                var password = Convert.ToString(CallTool("lngToStr8", record.Password), CultureInfo.InvariantCulture);
                body += password.Substring(0, 6);
                body += "0000"; // 首卡标志、组合开门组；当前业务均未启用。
                return body.PadRight(56, '0');
            }

            public string BuildOldDeleteFrame(ControllerUploadRecord record, int sequence)
            {
                if (record.ControllerSn < 0 || record.ControllerSn > 65535)
                    throw new InvalidOperationException("控制器序列号超出旧版协议范围");
                if (!Convert.ToBoolean(CallTool("isValidWg26Card", record.CardNo), CultureInfo.InvariantCulture))
                    throw new InvalidOperationException("WG 卡号不符合原门禁控制器规则");
                var serialHex = record.ControllerSn.ToString("X4", CultureInfo.InvariantCulture);
                var function = BuildIcCardDeleteFunction(record.CardNo, record.DoorNo, sequence);
                var body = serialHex.Substring(2, 2) + serialHex.Substring(0, 2) + function.PadRight(56, '0');
                body += Convert.ToString(CallTool("_checkSum", body), CultureInfo.InvariantCulture);
                return "7E" + body + "0D";
            }

            public long Send(string commMode, string ipAddress, int port, string frame, out string response)
            {
                bool ignored;
                return Send(commMode, ipAddress, port, frame, out response, out ignored);
            }

            public long Send(string commMode, string ipAddress, int port, string frame, out string response, out bool noReply, bool fast=false)
            {
                noReply = false;
                var ipMode = commMode == "IP";
                if (!ipMode && !System.Text.RegularExpressions.Regex.IsMatch(commMode ?? "", @"^COM[1-9]\d*$"))
                    throw new InvalidOperationException("iCCard 控制器通信方式无效，请核对 f_ComPort");
                if (ipMode && (String.IsNullOrWhiteSpace(ipAddress) || port <= 0 || port > 65535))
                    throw new InvalidOperationException("iCCard 控制器 IP 或端口未配置");
                var operation = Activator.CreateInstance(_operateType);
                try
                {
                    // 原软件此型号使用 UDP；bTCPIP=false 是供应商 DLL 的默认值，这里显式固定。
                    var tcpField = _operateType.GetField("bTCPIP", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
                    if (tcpField != null) tcpField.SetValue(operation, false);

                    var tcpClientIndex = 0;
                    var openArguments = new object[] { commMode, ipAddress, port.ToString(CultureInfo.InvariantCulture), 5000, tcpClientIndex };
                    var openResult = Convert.ToInt64(InvokeInstance(operation, "comm_open", openArguments), CultureInfo.InvariantCulture);
                    if (openResult != 0)
                    {
                        response = "";
                        return openResult;
                    }

                    var validPort = ipMode ? Convert.ToInt32(CallTool("getValidIPPort", port.ToString(CultureInfo.InvariantCulture)), CultureInfo.InvariantCulture) : 0;
                    var getArguments = new object[] { commMode, ipAddress, frame, fast?1800:5400, Convert.ToInt32(openArguments[4]), "", validPort };
                    var result = Convert.ToInt64(InvokeInstance(operation, "comm_get", getArguments), CultureInfo.InvariantCulture);
                    response = Convert.ToString(getArguments[5], CultureInfo.InvariantCulture);
                    noReply = result != 0 && String.IsNullOrWhiteSpace(response);
                    return result;
                }
                finally
                {
                    try { InvokeInstance(operation, "comm_close", new object[0]); }
                    catch { }
                }
            }

            private string WgDate(DateTime value)
            {
                var arguments = new object[] { value, (byte)0, (byte)0, (byte)0, (byte)0 };
                var result = Convert.ToInt64(InvokeStatic(_toolsType, "msDateToWgDate", arguments), CultureInfo.InvariantCulture);
                if (result != 0) throw new InvalidOperationException("门禁有效期无法转换为控制器格式");
                return Convert.ToString(CallTool("bytToStr", Convert.ToInt64(arguments[2])), CultureInfo.InvariantCulture) +
                       Convert.ToString(CallTool("bytToStr", Convert.ToInt64(arguments[1])), CultureInfo.InvariantCulture);
            }

            private object CallTool(string name, object argument)
            {
                return InvokeStatic(_toolsType, name, new[] { argument });
            }

            private static object InvokeStatic(Type type, string name, object[] arguments)
            {
                var method = FindMethod(type, name, arguments.Length, BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
                return method.Invoke(null, arguments);
            }

            private static object InvokeInstance(object instance, string name, object[] arguments)
            {
                var method = FindMethod(instance.GetType(), name, arguments.Length, BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
                return method.Invoke(instance, arguments);
            }

            private static MethodInfo FindMethod(Type type, string name, int parameterCount, BindingFlags flags)
            {
                var method = type.GetMethods(flags).FirstOrDefault(value => value.Name == name && value.GetParameters().Length == parameterCount);
                if (method == null) throw new MissingMethodException(type.FullName, name);
                return method;
            }
        }
    }
}
