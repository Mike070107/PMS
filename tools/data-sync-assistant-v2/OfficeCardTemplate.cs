using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;
using Pms.AccessCardAgent;

namespace Pms.DataSyncAssistant
{
    // 仅保存现场已验证三份模板的整体校验值。安装包不含模板、密钥或可用的卡数据。
    internal static class OfficeCardTemplate
    {
        private const string Approved = "F6718F28CFC797401A57819DB611FCED12E045B2288A70876A9BABEA355703C8";
        private static readonly string[] Names = {
            "枫桦景苑-初始化后未授权的空白卡.txt",
            "枫桦景苑-初始化后的新卡.txt",
            "枫桦景苑-only大铁门20170110.txt"
        };

        private const string ApprovedSingle = "7BD5CE70CB190CA203886C61B1A8893DDFECF1864D12186F4007667A50681AB8";

        // 只排除现有验卡规则允许变化的制造商数据和卡片编号。整份模板必须一致。
        internal static string InitializationFingerprint(CardProfile card)
        {
            var canonical = new CardProfile { Blocks = card.Blocks.ToArray() };
            canonical.Blocks[0] = new string('0',32);
            foreach (var i in new[] {48,52,56,60}) canonical.Blocks[i]="0000"+canonical.Blocks[i].Substring(4);
            return Fingerprint(new[]{canonical});
        }

        private static CardProfile ParseSingle(string file)
        {
            if (!File.Exists(file) || new FileInfo(file).Length > 16384)
                throw new InvalidOperationException("请选择完整的 MCT、TXT 或 1024 字节的 BIN、DUMP 文件。");
            var bytes = File.ReadAllBytes(file);
            var result = new CardProfile { Name="枫桦景苑新版初始化卡", Blocks=new string[64] };
            if (bytes.Length == 1024)
            {
                for (int i=0; i<64; i++)
                    result.Blocks[i]=BitConverter.ToString(bytes,i*16,16).Replace("-","");
                return result;
            }
            var extension=Path.GetExtension(file);
            if (String.Equals(extension,".bin",StringComparison.OrdinalIgnoreCase) ||
                String.Equals(extension,".dump",StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("BIN 或 DUMP 必须是完整的 1024 字节原始卡镜像。未更改已有模板。");
            var text = Encoding.UTF8.GetString(bytes).TrimStart('\uFEFF');
            if (!text.TrimStart().StartsWith("+Sector:",StringComparison.OrdinalIgnoreCase))
            {
                try { return CardProfiles.Parse("枫桦景苑",file); }
                catch (InvalidOperationException) { throw new InvalidOperationException("未识别为完整的 MCT、TXT、BIN 或 DUMP 模板。原配置已保留。"); }
            }
            using (var input = new StringReader(text))
            {
                for (int sector=0; sector<16; sector++)
                {
                    var header=(input.ReadLine()??"").Trim();
                    if (!String.Equals(header,"+Sector: "+sector,StringComparison.OrdinalIgnoreCase))
                        throw new InvalidOperationException("MCT 应包含按顺序排列的全部 16 个扇区。请核对原文件。");
                    for (int j=0; j<4; j++)
                    {
                        var line=(input.ReadLine()??"").Trim();
                        if (line.Length!=32 || !line.All(Uri.IsHexDigit))
                            throw new InvalidOperationException("MCT 数据不完整或含未读出的内容。请使用完整的初始化卡镜像。");
                        result.Blocks[sector*4+j]=line.ToUpperInvariant();
                    }
                }
                if (!String.IsNullOrWhiteSpace(input.ReadToEnd()))
                    throw new InvalidOperationException("MCT 存在多余数据。请只选择一张初始化卡的完整镜像。");
            }
            return result;
        }

        private static bool ValidExtra(CardProfileSet basic, CardProfile card, string expected)
        {
            return card!=null && card.Blocks!=null && card.Blocks.Length==64 &&
                card.Blocks.All(b=>b!=null && b.Length==32 && b.All(Uri.IsHexDigit)) &&
                Enumerable.Range(0,16).All(i=>card.Blocks[4*i+3]==basic.Initialized.Blocks[4*i+3]) &&
                InitializationFingerprint(card)==expected;
        }

        internal const string ExtraFile = "access-card-office-v2.dat";
        private const string ApprovedGate = "43E7C341B859B0EC00E7E414C62BC761282BE6DECBCAE4BE4DF61EE1D4415917";
        internal sealed class Supplement
        {
            public CardProfile Initial { get; set; }
            public CardProfile Gate { get; set; }
        }

        private static Supplement ReadExtra(string path)
        {
            return new JavaScriptSerializer().Deserialize<Supplement>(SecretStore.Load(path));
        }

        private static bool ValidSet(CardProfileSet basic, Supplement set, string expected, string gate)
        {
            return set!=null && (set.Initial!=null || set.Gate!=null) &&
                (set.Initial==null || ValidExtra(basic,set.Initial,expected)) &&
                (set.Gate==null || ValidExtra(basic,set.Gate,gate));
        }

        internal static bool InstallSupplement(string root, string[] files, string approved, string expected, string gate)
        {
            if (files.Length<1 || files.Length>2)
                throw new InvalidOperationException("请选择一份初始化卡、一份大铁门授权模板，或同时选择这两份文件。");
            var original = Path.Combine(root,CardProfiles.ProtectedFileName);
            if (!File.Exists(original))
                throw new InvalidOperationException("本机尚无基础发卡模板。请先导入原来的三份 TXT。");
            var basic = new JavaScriptSerializer().Deserialize<CardProfileSet>(SecretStore.Load(original));
            if (!Matches(basic,approved))
                throw new InvalidOperationException("本机原模板与枫桦景苑基础模板不一致。未更改已有配置。");
            var target=Path.Combine(root,ExtraFile);
            var exists=File.Exists(target);
            var next=exists?ReadExtra(target):new Supplement();
            if (exists && !ValidSet(basic,next,expected,gate))
                throw new InvalidOperationException("本机附加模板未通过校验，原配置已保留。");
            bool hasInit=false,hasGate=false,changed=false;
            foreach (var file in files)
            {
                var candidate=ParseSingle(file);
                if (ValidExtra(basic,candidate,gate))
                {
                    if (hasGate) throw new InvalidOperationException("选了两份大铁门授权模板。请只选一份，或配一份初始化模板。");
                    hasGate=true;
                    candidate.Name="枫桦景苑大铁门 20240319";
                    if (next.Gate==null) { next.Gate=candidate; changed=true; }
                }
                else if (ValidExtra(basic,candidate,expected) ||
                         InitializationFingerprint(candidate)==InitializationFingerprint(basic.Initialized))
                {
                    if (hasInit) throw new InvalidOperationException("选了两份初始化模板。请只选一份，或配一份大铁门授权模板。");
                    hasInit=true;
                    if (next.Initial==null && ValidExtra(basic,candidate,expected))
                    {
                        candidate.Name="枫桦景苑新版初始化卡";
                        next.Initial=candidate; changed=true;
                    }
                }
                else throw new InvalidOperationException("所选文件与已核对的初始化卡和 20240319 大铁门模板均不一致。原配置已保留。");
            }
            if (!changed) return false;
            var temp=Path.Combine(root,"card-profile-"+Guid.NewGuid().ToString("N")+".tmp");
            try
            {
                SaveProtected(temp,next);
                var saved=ReadExtra(temp);
                if (!ValidSet(basic,saved,expected,gate) ||
                    !SameBlocks(saved.Initial,next.Initial) || !SameBlocks(saved.Gate,next.Gate))
                    throw new InvalidOperationException("附加模板加密回读失败，原配置已保留。");
                if (exists) File.Replace(temp,target,null);
                else File.Move(temp,target);
                return true;
            }
            finally { if(File.Exists(temp)) File.Delete(temp); }
        }

        private static bool SameBlocks(CardProfile a, CardProfile b)
        {
            return a==null ? b==null : b!=null && a.Blocks.SequenceEqual(b.Blocks);
        }

        internal static string ImportSummary(string root, bool changed)
        {
            var path=Path.Combine(root,ExtraFile);
            var prefix=changed?"已加密保存并回读通过。":"本机已有相同模板，无需重复导入。";
            if(!File.Exists(path)) return prefix+"\n当前使用原三份模板。";
            var set=ReadExtra(path);
            if(set.Gate==null) return prefix+"\n已保存新版初始化模板。请再导入「枫桦景苑大铁门20240319」授权文件，完成前不写卡。";
            if(set.Initial==null) return prefix+"\n已启用 20240319 大铁门模板。当前支持旧初始化卡，请再导入新版初始化模板。";
            return prefix+"\n新旧初始化卡均可使用。新发卡采用 20240319 大铁门权限，写后逐块校验并整卡回读。";
        }

        internal static void AttachSingle(CardProfileSet basic, string root)
        {
            AttachSingle(basic,root,Approved,ApprovedSingle,ApprovedGate);
        }

        internal static void AttachSingle(CardProfileSet basic, string root, string approved, string expected, string gate)
        {
            var path=Path.Combine(root,ExtraFile);
            if (!File.Exists(path)) return;
            var set=ReadExtra(path);
            if (!Matches(basic,approved) || !ValidSet(basic,set,expected,gate))
                throw new InvalidOperationException("发卡模板校验未通过，已停止写入。");
            if (set.Gate==null)
                throw new InvalidOperationException("请先导入枫桦景苑大铁门20240319授权模板。");
            basic.AdditionalInitialized=set.Initial;
            basic.PreviousAuthorized=basic.Authorized;
            basic.Authorized=set.Gate;
        }

        internal static bool IsSupplement(string[] selected)
        {
            return selected.Length==2 || (selected.Length==1 && !Names.Contains(Path.GetFileName(selected[0]),StringComparer.OrdinalIgnoreCase));
        }

        private static void SaveProtected(string temp, object profile)
        {
            // 先在相同目录内加密、回读，再原子安装。只允许当前用户、管理员和本机服务访问。
            var security = new FileSecurity();
            security.SetAccessRuleProtection(true, false);
            foreach (var sid in new[] { WindowsIdentity.GetCurrent().User,
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null) })
                security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, AccessControlType.Allow));
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileSystemRights.FullControl,
                FileShare.None, 4096, FileOptions.None, security)) { }
            SecretStore.Save(temp, new JavaScriptSerializer().Serialize(profile));
        }

        public static bool Import(string root, string[] selected)
        {
            if (IsSupplement(selected)) return InstallSupplement(root,selected,Approved,ApprovedSingle,ApprovedGate);
            if (selected.Length == 1)
            {
                var dir = Path.GetDirectoryName(selected[0]);
                selected = Names.Select(name => Path.Combine(dir, name)).ToArray();
            }
            return InstallVerified(root, selected, Approved);
        }

        internal static string Fingerprint(IEnumerable<CardProfile> cards)
        {
            var normalized = String.Concat(cards.SelectMany(card => card.Blocks)).ToUpperInvariant();
            using (var sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(Encoding.ASCII.GetBytes(normalized))).Replace("-", "");
        }

        private static bool Matches(CardProfileSet profiles, string expected)
        {
            return profiles != null && profiles.SeedVersion == CardProfiles.CurrentSeedVersion &&
                new[] { profiles.Blank, profiles.Initialized, profiles.Authorized }.All(p => p != null && p.Blocks != null && p.Blocks.Length == 64) &&
                Fingerprint(new[] { profiles.Blank, profiles.Initialized, profiles.Authorized }) == expected;
        }

        internal static bool InstallVerified(string root, string[] files, string expected)
        {
            if (files.Length != 3 || files.Distinct(StringComparer.OrdinalIgnoreCase).Count() != 3)
                throw new InvalidOperationException("请在同一个文件夹中选中三份不同的枫桦景苑模板文件。");
            CardProfile[] cards;
            try
            {
                cards = files.Select(file => {
                    if (!File.Exists(file) || new FileInfo(file).Length > 256 * 1024)
                        throw new InvalidOperationException();
                    return CardProfiles.Parse("枫桦景苑", file);
                }).ToArray();
            }
            catch (Exception e)
            {
                throw new InvalidOperationException("未读到三份完整的 TXT 模板。请确认文件齐全、可读，或按住 Ctrl 一次选中三份原文件。", e);
            }
            var matched = (from i in Enumerable.Range(0,3)
                           from j in Enumerable.Range(0,3) where i != j
                           let ordered = new[] { cards[i], cards[j], cards[3-i-j] }
                           where Fingerprint(ordered) == expected select ordered).SingleOrDefault();
            if (matched == null)
                throw new InvalidOperationException("所选文件与枫桦景苑已验证的固定模板不一致。请核对三份原文件。");
            var profile = new CardProfileSet { Blank = matched[0], Initialized = matched[1],
                Authorized = matched[2], SeedVersion = CardProfiles.CurrentSeedVersion };
            profile.Blank.Name = "未加密空白卡";
            profile.Initialized.Name = "枫桦景苑已加密初始卡";
            profile.Authorized.Name = "枫桦景苑大铁门授权卡";
            Directory.CreateDirectory(root);
            var target = Path.Combine(root, CardProfiles.ProtectedFileName);
            var temp = Path.Combine(root, "card-profile-" + Guid.NewGuid().ToString("N") + ".tmp");
            if (File.Exists(target))
            {
                try
                {
                    var current = new JavaScriptSerializer().Deserialize<CardProfileSet>(SecretStore.Load(target));
                    if (Matches(current, expected)) return false;
                }
                catch (CryptographicException) { } // 其他电脑复制来的密文无法在本机使用。
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
                throw new InvalidOperationException("本机已有其他或不可读的发卡模板。已保留原配置，请联系管理员核对后再导入。");
            }
            try
            {
                SaveProtected(temp,profile);
                if (!Matches(CardProfiles.Load(temp), expected))
                    throw new InvalidOperationException("本机加密保存回读未通过，请重试。");
                File.Move(temp, target);
                return true;
            }
            finally { if (File.Exists(temp)) File.Delete(temp); }
        }
    }
}
