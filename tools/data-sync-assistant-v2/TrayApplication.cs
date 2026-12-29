using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.ServiceProcess;
using System.Web.Script.Serialization;
using Forms = System.Windows.Forms;

namespace Pms.DataSyncAssistant
{
    internal sealed class TrayApplication : IDisposable
    {
        private readonly Forms.NotifyIcon _icon;
        private readonly Forms.Timer _timer;
        private bool _exiting;
        private bool _disposed;
        private bool _handoffStarted;

        public TrayApplication()
        {
            var menu = new Forms.ContextMenuStrip();
            menu.Items.Add("打开 PMS 数据同步助手", null, delegate { OpenSettings(); });
            menu.Items.Add(new Forms.ToolStripSeparator());
            menu.Items.Add("刷新运行状态", null, delegate { Refresh(); });
            menu.Items.Add("隐藏状态图标（后台继续同步）", null, delegate { ExitTrayOnly(); });
            menu.Items.Add("退出助手（停止后台同步）", null, delegate { ExitCompletely(); });
            _icon = new Forms.NotifyIcon
            {
                Icon = Icon.ExtractAssociatedIcon(Process.GetCurrentProcess().MainModule.FileName) ?? SystemIcons.Application,
                Text = "PMS 数据同步助手",
                Visible = true,
                ContextMenuStrip = menu
            };
            _icon.DoubleClick += delegate { OpenSettings(); };
            _timer = new Forms.Timer { Interval = 15000 };
            _timer.Tick += delegate { Refresh(); };
            _timer.Start();
            Refresh();
        }

        private void Refresh()
        {
            if (TryHandoffToInstalledVersion()) return;
            var service = ServiceState();
            var detail = HealthState();
            var text = "PMS 数据同步助手：" + service;
            if (!String.IsNullOrWhiteSpace(detail)) text += "，" + detail;
            _icon.Text = text.Length > 63 ? text.Substring(0, 63) : text;
        }

        internal static bool ShouldHandoff(string installedVersion, string runningVersion)
        {
            // The launcher path differs from the running payload even after a successful upgrade.
            return UpdateManager.IsNewerVersion(installedVersion, runningVersion);
        }

        private bool TryHandoffToInstalledVersion()
        {
            if (_handoffStarted) return true;
            var state = UpdateManager.GetState();
            if (state == null || state.Phase != "installed" || String.IsNullOrWhiteSpace(state.InstalledExecutable) ||
                !ShouldHandoff(state.InstalledVersion, UpdateManager.CurrentVersion) ||
                !File.Exists(state.InstalledExecutable)) return false;
            var current = Path.GetFullPath(Process.GetCurrentProcess().MainModule.FileName);
            var installed = Path.GetFullPath(state.InstalledExecutable);
            UnifiedServiceManager.InstallTrayStartupForCurrentUser(installed);
            if (String.Equals(current, installed, StringComparison.OrdinalIgnoreCase)) return false;
            _handoffStarted = true;
            Process.Start(new ProcessStartInfo
            {
                FileName = installed,
                Arguments = "--tray-after " + Process.GetCurrentProcess().Id,
                UseShellExecute = true
            });
            ExitTrayOnly();
            return true;
        }

        private static string ServiceState()
        {
            try
            {
                using (var service = new ServiceController(UnifiedServiceManager.ServiceName))
                    return service.Status == ServiceControllerStatus.Running ? "服务运行中" : "服务" + service.Status;
            }
            catch { return "服务未安装"; }
        }

        private static string HealthState()
        {
            try
            {
                var path = Path.Combine(new ConfigurationStore().RootPath, "health.json");
                if (!File.Exists(path)) return "等待首次检测";
                var root = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(path)) as System.Collections.Generic.Dictionary<string, object>;
                var values = root == null || !root.ContainsKey("connections") ? null : root["connections"] as object[];
                if (values == null || values.Length == 0) return "没有启用的连接";
                var now = DateTimeOffset.Now;
                if (!RuntimeHealth.IsPublished(root, now)) return "运行状态已过期";
                if (!UnifiedServiceManager.IsRunning()) return "后台服务未运行";
                var online = values.Count(value => RuntimeHealth.IsPmsConnected(
                    value as System.Collections.Generic.Dictionary<string, object>, now));
                return online + "/" + values.Length + " 个连接在线";
            }
            catch { return "状态文件暂不可读"; }
        }

        private static void OpenSettings()
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = Process.GetCurrentProcess().MainModule.FileName,
                UseShellExecute = true
            });
        }

        private void ExitTrayOnly()
        {
            if (_exiting) return;
            _exiting = true;
            Dispose();
            System.Windows.Application.Current.Shutdown();
        }

        private void ExitCompletely()
        {
            if (_exiting) return;
            _exiting = true;
            try
            {
                UnifiedServiceManager.RunElevated("--stop-service");
                Dispose();
                System.Windows.Application.Current.Shutdown();
            }
            catch (Exception exception)
            {
                _exiting = false;
                Forms.MessageBox.Show("后台服务没有停止，助手仍在运行。\n\n" + exception.Message,
                    "退出未完成", Forms.MessageBoxButtons.OK, Forms.MessageBoxIcon.Warning);
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            _timer.Stop();
            _timer.Dispose();
            _icon.Visible = false;
            _icon.Dispose();
        }
    }
}
