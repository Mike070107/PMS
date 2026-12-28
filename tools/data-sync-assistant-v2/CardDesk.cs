using System;
using System.Collections.Generic;
using System.Data;
using System.Data.SqlClient;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;

namespace Pms.AccessCardAgent
{
    internal sealed class CardDeskTask
    {
        public string id { get; set; }
        public string lease { get; set; }
        public bool readBackOnly { get; set; }
        public string newName { get; set; }
        public string target { get; set; }
        public string stage { get; set; }
        public string uid { get; set; }
        public string wgCardNo { get; set; }
        public string sourceId { get; set; }
        public string personId { get; set; }
        public string personName { get; set; }
        public string issuedAt { get; set; }
        public int? icNo { get; set; }
        public bool phase2 { get; set; }
        public AccessTargetBuilding[] targetBuildings { get; set; }
    }

    internal sealed partial class AgentApiClient
    {
        public CardDeskTask ClaimDesk()
        {
            var r = Post("/access-card-agent/desk/claim", new {});
            return r.ContainsKey("task") && r["task"] != null ? _json.ConvertToType<CardDeskTask>(r["task"]) : null;
        }
        public void ReportDesk(object result) { Post("/access-card-agent/desk/report",result); }
    }

    internal sealed partial class AgentLoop
    {
        private void HandleDesk(CardDeskTask task)
        {
            object record = null;
            AccessPermissionResult[] permissions = null;
            string error = null;
            string profileName=null;
            int? confirmedId=null;
            object[] receipts=null;
            bool unchanged=false;
            var uid = task.uid;
            try
            {
                if (_config.Kind=="issuer" && task.stage=="scan") uid = CardReader.ReadUid().ToUpperInvariant();
                else if (_config.Kind=="issuer" && task.stage=="reset")
                    CardReader.Retire(CardProfiles.Load(_config.CardProfileFile()),uid,task.icNo);
                else if (_config.Kind=="legacy_sync" && new[]{"lookup","verify","remove","move"}.Contains(task.stage))
                    record=LegacyDatabase.DeskCard(_config,LoadSecret("legacy-db-password.dat"),task);
                else if(_config.Kind=="access_gateway" && new[]{"moveProfile","moveRevoke","moveGrant"}.Contains(task.stage))
                {
                    var password=LoadSecret("iccard-db-password.dat");
                    var target=task.stage=="moveProfile"?task.targetBuildings.Last():task.targetBuildings.Single();
                    var single=new AgentTask {action="authorize_existing_card",icCardNo=uid,wgCardNo=task.wgCardNo,
                        displayName=task.newName,address=task.newName,targetBuildings=new[]{target},targetBuildingIds=new object[]{target.id}};
                    if(task.stage=="moveProfile")
                    {
                        AccessGatewayDatabase.MoveProfile(_config,password,single);
                        profileName=task.newName;
                    }
                    else
                    {
                        bool revoke=task.stage=="moveRevoke";
                        single.operation=revoke?"controller_revoke":"controller_upload";
                        object[] results;
                        if(revoke)
                        {
                            var removed=AccessControllerUploader.Revoke(_config,password,single);
                            results=AccessGatewayDatabase.RemovePermissions(_config,password,single,removed);
                        }
                        else
                        {
                            AccessGatewayDatabase.Activate(_config,password,single);
                            results=AccessControllerUploader.Upload(_config,password,single);
                        }
                        if(!TransferConfirmed(target,revoke,results))
                            error=revoke?"原楼栋撤权未确认，请检查原楼栋控制器":"新楼栋授权未确认，请检查新楼栋控制器";
                        else {confirmedId=target.id;receipts=results;}
                        permissions=AccessGatewayDatabase.FindPermissions(_config,password,
                            new[]{new AccessPermissionTaskCard {icCardNo=uid,wgCardNo=task.wgCardNo}});
                    }
                }
                else if (_config.Kind=="access_gateway" && (task.stage=="permissions" || task.stage=="revoke"))
                {
                    var password = LoadSecret("iccard-db-password.dat");
                    var subjects = new[]{new AccessPermissionTaskCard {icCardNo=uid,wgCardNo=task.wgCardNo}};
                    permissions = AccessGatewayDatabase.FindPermissions(_config,password,subjects);
                    if(task.stage=="revoke")
                    {
                        var current = RemainingTargets(task.targetBuildings,permissions);
                        if(current.Length>0)
                        {
                            var retire=new AgentTask { operation="controller_revoke",icCardNo=uid,wgCardNo=task.wgCardNo,
                                targetBuildings=current,targetBuildingIds=current.Select(x=>(object)x.id).ToArray() };
                            var results=AccessControllerUploader.ExecutePerBuilding(retire,delegate(AgentTask single){
                                var removed=AccessControllerUploader.Revoke(_config,password,single);
                                return AccessGatewayDatabase.RemovePermissions(_config,password,single,removed);
                            });
                            if(AccessControllerUploader.HasRemovalFailures(current,results))
                                error=AccessControllerUploader.RemovalFailureMessage(current,results);
                        }
                        permissions=AccessGatewayDatabase.FindPermissions(_config,password,subjects);
                        if(permissions.Length>0)
                            error="未撤销楼栋："+String.Join("、",permissions.Select(p=>p.buildingNo).Distinct())+"。请检查主板后重试。";
                    }
                }
                else throw new InvalidOperationException("工作站或任务类型不符");
            }
            catch (RoomEditRejected ex) { error=ex.Message;unchanged=true; }
            catch (SqlException ex) { error = "捷顺数据库操作未确认（"+ex.Number+"），请检查数据库和操作权限后重试"; }
            catch (Exception ex)
            {
                error = ex is InvalidOperationException && ex.Message.StartsWith("注销：") ? ex.Message.Substring(3) :
                    task.stage=="moveProfile" ? "二期门禁房号同步未确认，请核对人员绑定和楼栋分组" :
                    task.stage=="moveRevoke" || task.stage=="moveGrant" ? "控制器或权限回读未确认，请检查二期门禁网关" :
                    task.stage=="scan" ? "未读到卡号，请放稳卡片后重新查询" :
                    task.stage=="reset" ? "实卡恢复未通过回读，请保持原卡在读卡器上核对后重试" :
                    task.stage=="revoke" || task.stage=="permissions" ? "楼栋门禁核对未完成，请检查门禁网关后重试" :
                    "捷顺登记核对未通过，请核对原卡记录";
            }
            // A lost HTTP response must never be reported as a failed physical write.
            _api.ReportDesk(new {task.id,task.lease,task.stage,uid,ok=error==null,error,unchanged,record,permissions,profileName,confirmedId,receipts});
        }

        internal static bool TransferConfirmed(AccessTargetBuilding target,bool revoke,object[] results)
        {
            string status=revoke?"controller_removed":"controller_uploaded";
            return results!=null && results.Length>0 && results.All(r=>{
                var item=r as AccessControllerUploadResult;
                return item!=null && item.buildingId==target.id && item.status==status;
            });
        }

        internal static AccessTargetBuilding[] RemainingTargets(AccessTargetBuilding[] original,AccessPermissionResult[] live)
        {
            var result=new List<AccessTargetBuilding>();
            foreach(var p in live)
            {
                int no;
                if(!Int32.TryParse(p.buildingNo,out no))throw new InvalidOperationException("注销：无法识别门禁楼栋，请核对权限");
                var target=original.SingleOrDefault(x=>x.accessSystem==p.accessSystem && x.buildingNo==no.ToString(CultureInfo.InvariantCulture));
                if(target==null)throw new InvalidOperationException("注销：楼栋授权已改变，请核对新增权限，未自动扩大撤权范围");
                if(!result.Contains(target))result.Add(target);
            }
            return result.ToArray();
        }
    }

    internal static partial class CardReader
    {
        internal static void Retire(CardProfileSet profiles,string expected,int? issuedNo)
        {
            using(var s=Open())
            {
                var before=Inspect(s,profiles);
                if(before.Uid!=expected)throw new InvalidOperationException("注销：卡片已更换，请放回查询时的原卡");
                var initial=profiles.AdditionalInitialized ?? profiles.Initialized;
                var template=initial.Block(48);
                int initialNo=(template[0]<<8)|template[1];
                if(before.State==PropertyCardState.Initialized && before.IcNo==initialNo && Matches(before.Blocks,initial,false))return;
                if(before.State!=PropertyCardState.Authorized || !issuedNo.HasValue || before.IcNo!=issuedNo)
                    throw new InvalidOperationException("注销：原卡授权状态或编号不匹配，未写入，请核对原登记");
                WriteAndVerify(s,before.Blocks,Enumerable.Range(0,64).Select(initial.Block).ToArray(),profiles);
                var after=Inspect(s,profiles);
                if(after.Uid!=expected || after.State!=PropertyCardState.Initialized || after.IcNo!=initialNo || !Matches(after.Blocks,initial,false))
                    throw new InvalidOperationException("注销：恢复初始化后回读不一致，登记已保留，请核对原卡");
            }
        }
    }

    internal sealed class RoomEditRejected : Exception
    {
        public RoomEditRejected(string message) : base(message) {}
    }

    internal static partial class LegacyDatabase
    {
        internal static string NextRoomName(string target,IEnumerable<string> names)
        {
            int max=0;
            foreach(var name in names)
            {
                int value;
                if(TrySequence(target,name,out value))max=Math.Max(value,max);
            }
            string result=target+"/"+checked(max+1).ToString(CultureInfo.InvariantCulture);
            if(result.Length>20)throw new RoomEditRejected("新房号超过捷顺姓名长度，请核对");
            return result;
        }

        private static string MoveRoom(SqlCommand cmd,CardDeskTask task,string sourceId,string personId,string name)
        {
            if(sourceId==null || sourceId!=task.sourceId || personId!=task.personId ||
                !Regex.IsMatch(task.target??"", @"^\d+/\d+/\d+$"))
                throw new RoomEditRejected("捷顺原卡或房号不匹配，请重新查询");
            cmd.Parameters.Add("@person",SqlDbType.BigInt).Value=Int64.Parse(personId);
            cmd.CommandText="SELECT COUNT(*) FROM MC.CardInfo WITH (UPDLOCK,HOLDLOCK) WHERE PersonID=@person";
            if(Convert.ToInt32(cmd.ExecuteScalar())!=1)
                throw new RoomEditRejected("该人事资料关联多张卡，请先核对，未修改");
            // A committed write may have lost its HTTP receipt. Return the existing allocation.
            if(Regex.IsMatch(name, "^"+Regex.Escape(task.target)+@"/[1-9]\d*$"))return name;
            if(task.readBackOnly)throw new RoomEditRejected("未查到本次房号变更，请重新查询后确认");
            if(name!=task.personName || name.StartsWith("已隐藏"))
                throw new RoomEditRejected("捷顺原房号已经变化，请刷新后核对");
            cmd.CommandText=@"SELECT Name FROM HR.Person WITH (UPDLOCK,HOLDLOCK) WHERE Name LIKE @candidate ESCAPE '\'";
            cmd.Parameters.Add("@candidate",SqlDbType.NVarChar,120).Value=CandidateLike(task.target);
            var names=new List<string>();
            using(var rows=cmd.ExecuteReader())while(rows.Read())names.Add(Convert.ToString(rows[0]));
            var next=NextRoomName(task.target,names);
            cmd.Parameters.Add("@old",SqlDbType.NVarChar,100).Value=name;
            cmd.Parameters.Add("@next",SqlDbType.NVarChar,20).Value=next;
            cmd.CommandText=@"SET XACT_ABORT ON;
                UPDATE HR.Person SET Name=@next WHERE ID=@person AND Name=@old;
                IF @@ROWCOUNT<>1 RAISERROR('Person changed',16,1);
                SELECT p.Name FROM HR.Person p JOIN MC.CardInfo c ON c.PersonID=p.ID
                WHERE p.ID=@person AND c.IDNO=@uid";
            if(Convert.ToString(cmd.ExecuteScalar()).Trim()!=next)
                throw new RoomEditRejected("捷顺人事资料回读不符，修改已回滚");
            return next;
        }

        internal static object DeskCard(AgentConfig config,string password,CardDeskTask task)
        {
            if (!Regex.IsMatch(task.uid??"","^[0-9A-F]{8}$")) throw new InvalidOperationException("注销：无效卡号");
            using(var db=new SqlConnection(ConnectionString(config,password)))
            {
                db.Open();
                using(var tx=db.BeginTransaction(IsolationLevel.Serializable))
                using(var cmd=db.CreateCommand())
                {
                    cmd.Transaction=tx;cmd.CommandTimeout=10;
                    cmd.CommandText=@"SELECT TOP 2 c.ID,c.PersonID,c.ICNO,p.Name,c.IssueDate
                        FROM MC.CardInfo c WITH (HOLDLOCK) LEFT JOIN HR.Person p ON c.PersonID=p.ID
                        WHERE c.IDNO=@uid ORDER BY c.ID DESC";
                    cmd.Parameters.Add("@uid",SqlDbType.VarChar,20).Value=task.uid;
                    string sourceId=null,personId=null,personName=null,issuedAt=null;
                    int icNo=0;
                    using(var r=cmd.ExecuteReader())
                    {
                        if(r.Read())
                        {
                            sourceId=Convert.ToString(r[0],CultureInfo.InvariantCulture);
                            personId=Convert.ToString(r[1],CultureInfo.InvariantCulture);
                            Int32.TryParse(Convert.ToString(r[2],CultureInfo.InvariantCulture),out icNo);
                            personName=Convert.ToString(r[3]).Trim();issuedAt=ReadDateText(r,4);
                            if(r.Read())throw new RoomEditRejected("该卡存在多条捷顺登记，请先核对");
                        }
                    }
                    if(task.stage=="move")
                    {
                        personName=MoveRoom(cmd,task,sourceId,personId,personName);
                        tx.Commit();
                        return new {sourceId,personId,personName};
                    }
                    if(task.stage=="lookup")
                    {
                        tx.Commit();
                        if(sourceId==null)return null;
                        return new {sourceId,personId,personName,issuedAt,icNo};
                    }
                    if(sourceId==null && task.stage=="remove"){tx.Commit();return null;}
                    if(sourceId==null || sourceId!=task.sourceId || personId!=task.personId || personName!=task.personName || issuedAt!=task.issuedAt || icNo<=0 || icNo!=task.icNo)
                        throw new InvalidOperationException("注销：捷顺原登记已改变，请重新核对，未删除");
                    if(task.stage=="verify" && task.phase2)
                    {
                        cmd.CommandText=@"SELECT TOP 1 1 FROM MC.CardInfo WHERE IDNO<>@uid AND LEFT(IDNO,6)=LEFT(@uid,6)";
                        if(cmd.ExecuteScalar()!=null)throw new InvalidOperationException("注销：捷顺存在共用楼栋卡号的其他 IC 卡，未写卡，请核对原登记");
                    }
                    if(task.stage=="remove")
                    {
                        cmd.Parameters.Add("@source",SqlDbType.BigInt).Value=Int64.Parse(sourceId);
                        cmd.Parameters.Add("@person",SqlDbType.BigInt).Value=Int64.Parse(personId);
                        cmd.CommandText=@"SET XACT_ABORT ON;
                          DELETE FROM MC.CardInfo WHERE ID=@source AND PersonID=@person AND IDNO=@uid;
                          IF @@ROWCOUNT<>1 RAISERROR('Card binding changed',16,1);
                          SELECT COUNT(*) FROM MC.CardInfo WHERE IDNO=@uid OR ID=@source;";
                        if(Convert.ToInt32(cmd.ExecuteScalar())!=0)throw new InvalidOperationException("注销：捷顺删除回读失败，事务已回滚");
                    }
                    tx.Commit();return null;
                }
            }
        }
    }
}
