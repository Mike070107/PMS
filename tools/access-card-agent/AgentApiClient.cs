using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Text;
using System.Web.Script.Serialization;

namespace Pms.AccessCardAgent
{
    internal sealed partial class AgentApiClient
    {
        public const string Version = "0.10.0";
        private readonly AgentConfig _config;
        private readonly string _token;
        private readonly string _version;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private int _timeoutMs = 15000;
        private string _connectionGroup;

        // Never share the queue's JavaScriptSerializer or HTTP connection slots with a heartbeat.
        internal AgentApiClient CreateHeartbeatClient()
        {
            return new AgentApiClient(_config, _token, _version)
            {
                _timeoutMs = 5000,
                _connectionGroup = "parking-heartbeat-" + Guid.NewGuid().ToString("N")
            };
        }

        public AgentApiClient(AgentConfig config, string token) : this(config, token, Version)
        {
        }

        public AgentApiClient(AgentConfig config, string token, string version)
        {
            _config = config;
            _token = token;
            _version = String.IsNullOrWhiteSpace(version) ? Version : version;
        }

        public bool DeskPending { get; private set; }
        public void Heartbeat(Dictionary<string, bool> capabilities)
        {
            var health=Post("/access-card-agent/heartbeat", new Dictionary<string, object>
            {
                { "version", _version },
                { "capabilities", capabilities }
            });
            DeskPending=health!=null && health.ContainsKey("deskPending") && true.Equals(health["deskPending"]);
        }

        public AgentTask Claim()
        {
            var result = Post("/access-card-agent/claim", new Dictionary<string, object>());
            if (!result.ContainsKey("task") || result["task"] == null) return null;
            return _json.ConvertToType<AgentTask>(result["task"]);
        }

        public LegacyHistoryTask ClaimLegacyHistory()
        {
            var result = Post("/access-card-agent/legacy-history/claim", new Dictionary<string, object>());
            if (!result.ContainsKey("task") || result["task"] == null) return null;
            return _json.ConvertToType<LegacyHistoryTask>(result["task"]);
        }

        public ParkingQueryTask ClaimParkingQuery()
        {
            var result = Post("/access-card-agent/parking/queries/claim", new Dictionary<string, object>());
            if (!result.ContainsKey("task") || result["task"] == null) return null;
            return _json.ConvertToType<ParkingQueryTask>(result["task"]);
        }

        public ParkingOwnerUpdateTask ClaimParkingOwnerUpdate()
        {
            var result = Post("/access-card-agent/parking/owners/updates/claim", new Dictionary<string, object>());
            if (!result.ContainsKey("task") || result["task"] == null) return null;
            return _json.ConvertToType<ParkingOwnerUpdateTask>(result["task"]);
        }

        public ParkingOperationTask ClaimParkingOperation()
        {
            var result = Post("/access-card-agent/parking/operations/claim", new Dictionary<string, object>());
            if (!result.ContainsKey("task") || result["task"] == null) return null;
            return _json.ConvertToType<ParkingOperationTask>(result["task"]);
        }

        internal AgentApiClient ForIndependentWork()
        {
            return new AgentApiClient(_config,_token,_version) { _timeoutMs=15000, _connectionGroup="card-index" };
        }

        public CardIndexPage ClaimIndexPage()
        {
            var result=Post("/access-card-agent/card-index/claim",new {});
            return result.ContainsKey("task") && result["task"]!=null ? _json.ConvertToType<CardIndexPage>(result["task"]) : null;
        }

        public bool ReportIndexPage(CardIndexPage task,List<object> rows)
        {
            var result=Post("/access-card-agent/card-index/report",new {leaseId=task.leaseId,rows=rows});
            return result.ContainsKey("more") && Convert.ToBoolean(result["more"]);
        }

        public LegacyCardCheckTask ClaimLegacyCardCheck()
        {
            var result = Post("/access-card-agent/legacy-card-check/claim", new Dictionary<string, object>());
            if (!result.ContainsKey("task") || result["task"] == null) return null;
            return _json.ConvertToType<LegacyCardCheckTask>(result["task"]);
        }

        public AccessPermissionTask ClaimAccessPermissions()
        {
            var result = Post("/access-card-agent/access-permissions/claim", new Dictionary<string, object>());
            if (!result.ContainsKey("task") || result["task"] == null) return null;
            return _json.ConvertToType<AccessPermissionTask>(result["task"]);
        }

        public AgentTask ClaimHistoryAuthorization()
        {
            var result = Post("/access-card-agent/history-authorizations/claim", new Dictionary<string, object>());
            if (!result.ContainsKey("task") || result["task"] == null) return null;
            return _json.ConvertToType<AgentTask>(result["task"]);
        }

        public void Report(AgentReport report)
        {
            Post("/access-card-agent/report", report);
        }

        public void ReportLegacyHistory(LegacyHistoryReport report)
        {
            Post("/access-card-agent/legacy-history/report", report);
        }

        public void ReportParkingQuery(ParkingQueryReport report)
        {
            Post("/access-card-agent/parking/queries/report", report);
        }

        public void ReportParkingOwnerUpdate(ParkingOwnerUpdateReport report)
        {
            Post("/access-card-agent/parking/owners/updates/report", report);
        }

        public void ReportParkingOperation(ParkingOperationReport report)
        {
            Post("/access-card-agent/parking/operations/report", report);
        }

        public void ReportLegacyCardCheck(LegacyCardCheckReport report)
        {
            Post("/access-card-agent/legacy-card-check/report", report);
        }

        public void ReportAccessPermissions(AccessPermissionReport report)
        {
            Post("/access-card-agent/access-permissions/report", report);
        }

        public void ReportHistoryAuthorization(AccessCardAuthorizationReport report)
        {
            Post("/access-card-agent/history-authorizations/report", report);
        }

        public Dictionary<string, object> CardPreflight(int itemId, string icCardNo)
        {
            return Post("/access-card-agent/card-preflight", new Dictionary<string, object>
            {
                { "itemId", itemId },
                { "icCardNo", icCardNo }
            });
        }

        internal void PairIssuer(string deviceToken)
        {
            Post("/access-card-agent/pair", new Dictionary<string, object> { { "deviceToken", deviceToken } });
        }

        private Dictionary<string, object> Post(string path, object body)
        {
            var request = (HttpWebRequest)WebRequest.Create(_config.BaseUrl + path);
            request.Method = "POST";
            request.ContentType = "application/json; charset=utf-8";
            request.Headers["Authorization"] = "Bearer " + _token;
            request.Headers["X-Agent-Id"] = _config.AgentId;
            if(path=="/access-card-agent/claim" && _config.Kind=="issuer") request.Headers["X-Card-Review"]="1";
            request.Timeout = _timeoutMs;
            request.ReadWriteTimeout = _timeoutMs;
            if (_connectionGroup != null) request.ConnectionGroupName = _connectionGroup;
            var bytes = Encoding.UTF8.GetBytes(_json.Serialize(body));
            request.ContentLength = bytes.Length;
            using (var stream = request.GetRequestStream()) stream.Write(bytes, 0, bytes.Length);
            try
            {
                using (var response = (HttpWebResponse)request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream()))
                    return _json.Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
            }
            catch (WebException exception)
            {
                var response = exception.Response as HttpWebResponse;
                var detail = exception.Message;
                if (response != null)
                {
                    using (var reader = new StreamReader(response.GetResponseStream())) detail = reader.ReadToEnd();
                }
                throw new InvalidOperationException("PMS 接口调用失败：" + detail, exception);
            }
        }
    }

    internal sealed class CardIndexPage
    {
        public string leaseId {get;set;}
        public string afterId {get;set;}
        public bool fullScan {get;set;}
        public string since {get;set;}
    }

    internal sealed class AgentTask
    {
        public int taskId { get; set; }
        public string action { get; set; }
        public string operation { get; set; }
        public int itemId { get; set; }
        public int batchId { get; set; }
        public int attempt { get; set; }
        public string address { get; set; }
        public string displayName { get; set; }
        public string roomKey { get; set; }
        public int batchSequence { get; set; }
        public string projectPhase { get; set; }
        public string accessSystem { get; set; }
        public string icCardNo { get; set; }
        public string wgCardNo { get; set; }
        public int? legacyIcNo { get; set; }
        public string cardTemplateVersion { get; set; }
        public int? durationSeconds { get; set; }
        public object[] targetBuildingIds { get; set; }
        public AccessTargetBuilding[] targetBuildings { get; set; }

        internal AgentTask ForBuilding(AccessTargetBuilding building)
        {
            var task = (AgentTask)MemberwiseClone();
            task.targetBuildings = new[] { building };
            task.targetBuildingIds = new object[] { building.id };
            return task;
        }
    }

    internal sealed class AccessCardAuthorizationReport
    {
        public int taskId { get; set; }
        public string result { get; set; }
        public object[] controllerResults { get; set; }
        public string errorMessage { get; set; }
    }

    internal sealed class AccessTargetBuilding
    {
        public int id { get; set; }
        public string buildingNo { get; set; }
        public string accessSystem { get; set; }
    }

    internal sealed class AgentReport
    {
        public Dictionary<string, long> cardTimingMs { get; set; }
        public int? reviewAttempt { get; set; }
        public int? reviewedIcNo { get; set; }
        public int itemId { get; set; }
        public string result { get; set; }
        public string icCardNo { get; set; }
        public string legacyPersonNo { get; set; }
        public int? legacyHouseSequence { get; set; }
        public object[] controllerResults { get; set; }
        public string errorRef { get; set; }
        public string errorMessage { get; set; }
    }

    internal sealed class LegacyHistoryTask
    {
        public int snapshotId { get; set; }
        public string roomKey { get; set; }
    }

    internal sealed class LegacyHistoryReport
    {
        public int snapshotId { get; set; }
        public string result { get; set; }
        public int issuedCount { get; set; }
        public int nextSequence { get; set; }
        public List<LegacyHistoryEntry> history { get; set; }
        public string errorMessage { get; set; }
    }

    internal sealed class ParkingQueryTask
    {
        public string database { get; set; }
        public int queryId { get; set; }
        public string term { get; set; }
        public string queryKind { get; set; }
        public string startDate { get; set; }
        public string endDate { get; set; }
    }

    internal sealed class ParkingQueryReport
    {
        public int queryId { get; set; }
        public string result { get; set; }
        public List<ParkingSearchRow> rows { get; set; }
        public string errorMessage { get; set; }
    }

    internal sealed class ParkingOwnerValues
    {
        public string name { get; set; }
        public string phone { get; set; }
        public string room { get; set; }
        public string note { get; set; }
    }

    internal sealed class ParkingOwnerFieldHints
    {
        public string name { get; set; }
        public string phone { get; set; }
        public string room { get; set; }
        public string note { get; set; }
    }

    internal sealed class ParkingOwnerUpdateTask
    {
        public int taskId { get; set; }
        public string database { get; set; }
        public string externalOwnerId { get; set; }
        public string plate { get; set; }
        public ParkingOwnerValues expected { get; set; }
        public ParkingOwnerValues values { get; set; }
        public ParkingOwnerFieldHints fieldHints { get; set; }
    }

    internal sealed class ParkingOwnerUpdateReport
    {
        public int taskId { get; set; }
        public string result { get; set; }
        public ParkingOwnerValues values { get; set; }
        public string errorMessage { get; set; }
    }

    internal sealed class ParkingOperationTask
    {
        public int taskId { get; set; }
        public string kind { get; set; }
        public string database { get; set; }
        public string sourceRecordId { get; set; }
        public Dictionary<string, object> payload { get; set; }
        public Dictionary<string, object> expected { get; set; }
    }

    internal sealed class ParkingOperationReport
    {
        public int taskId { get; set; }
        public string result { get; set; }
        public Dictionary<string, object> values { get; set; }
        public string errorMessage { get; set; }
    }

    internal sealed class LegacyCardCheckTask
    {
        public int checkId { get; set; }
        public string icCardNo { get; set; }
        public int[] reservedLegacyIcNos { get; set; }
    }

    internal sealed class LegacyCardCheckReport
    {
        public int checkId { get; set; }
        public string result { get; set; }
        public List<LegacyCardMatch> matches { get; set; }
        public int? allocatedIcNo { get; set; }
        public string errorMessage { get; set; }
    }

    internal sealed class AccessPermissionTask
    {
        public int snapshotId { get; set; }
        public AccessPermissionTaskCard[] cards { get; set; }
    }

    internal sealed class AccessPermissionTaskCard
    {
        public string icCardNo { get; set; }
        public string wgCardNo { get; set; }
    }

    internal sealed class AccessPermissionReport
    {
        public int snapshotId { get; set; }
        public string result { get; set; }
        public AccessPermissionResult[] permissions { get; set; }
        public string errorMessage { get; set; }
    }
}
