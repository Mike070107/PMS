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

        public static bool Import(string root, string[] selected)
        {
            if (selected.Length == 1 && Names.Contains(Path.GetFileName(selected[0]), StringComparer.OrdinalIgnoreCase))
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
                if (!Matches(CardProfiles.Load(temp), expected))
                    throw new InvalidOperationException("本机加密保存回读未通过，请重试。");
                File.Move(temp, target);
                return true;
            }
            finally { if (File.Exists(temp)) File.Delete(temp); }
        }
    }
}
