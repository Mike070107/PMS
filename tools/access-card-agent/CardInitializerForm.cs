using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Media;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Pms.AccessCardAgent
{
    /** 采购空白卡的离线批量加密工具；不连 PMS，不分配 ICNO，不写业主权限。 */
    internal sealed class CardInitializerForm : Form
    {
        private const string TemplateKeyLabel = "内置模板（逐扇区密钥）";
        private readonly string _profilePath;
        private readonly Label _readerState = new Label();
        private readonly Label _cardState = new Label();
        private readonly Label _count = new Label();
        private readonly Label _summary = new Label();
        private readonly Label _message = new Label();
        private readonly Label _templateKeys = new Label();
        private readonly TextBox _readKey = new TextBox();
        private readonly TextBox _writeKey = new TextBox();
        private readonly ListView _log = new ListView();
        private readonly Button _primary = new Button();
        private readonly Timer _timer = new Timer();
        private bool _running;
        private bool _busy;
        private bool _waitForRemoval;
        private int _completed;
        private int _alreadyInitialized, _alreadyAuthorized, _rejected, _failed;
        private int _serial;
        private CardProfileSet _baseProfiles;
        private readonly HashSet<string> _seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly string _logPath;

        public CardInitializerForm(string root)
        {
            _profilePath = Path.Combine(root, CardProfiles.ProtectedFileName);
            _logPath = Path.Combine(root, "logs", "card-initializer-" + DateTime.Now.ToString("yyyyMMdd") + ".csv");
            Text = "枫桦景苑门禁卡加密初始化助手";
            Font = new Font("Microsoft YaHei UI", 10F);
            AutoScaleMode = AutoScaleMode.Dpi;
            StartPosition = FormStartPosition.CenterScreen;
            MinimumSize = new Size(780, 820);
            ClientSize = new Size(920, 880);
            BackColor = Color.FromArgb(244, 250, 249);
            Icon = SystemIcons.Shield;

            var shell = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(28), ColumnCount = 1, RowCount = 9 };
            shell.RowStyles.Add(new RowStyle(SizeType.AutoSize));   // 标题
            shell.RowStyles.Add(new RowStyle(SizeType.AutoSize));   // 说明
            shell.RowStyles.Add(new RowStyle(SizeType.AutoSize));   // 设备状态
            shell.RowStyles.Add(new RowStyle(SizeType.AutoSize));   // 密钥
            shell.RowStyles.Add(new RowStyle(SizeType.AutoSize));   // 模板密钥说明
            shell.RowStyles.Add(new RowStyle(SizeType.AutoSize));   // 进度
            shell.RowStyles.Add(new RowStyle(SizeType.Percent, 100)); // 记录表：占满剩余高度
            shell.RowStyles.Add(new RowStyle(SizeType.Absolute, 64)); // 提示
            shell.RowStyles.Add(new RowStyle(SizeType.AutoSize));   // 主按钮
            Controls.Add(shell);

            shell.Controls.Add(new Label {
                Text = "枫桦景苑门禁卡加密初始化",
                AutoSize = true, Font = new Font(Font.FontFamily, 20F, FontStyle.Bold),
                ForeColor = Color.FromArgb(19, 78, 74), Margin = new Padding(0, 0, 0, 8)
            });
            shell.Controls.Add(new Label {
                Text = "仅用于将采购的未加密空白卡制作成本小区初始卡。本工具不写房号、不授权大门、不连接捷顺数据库。",
                AutoSize = true, MaximumSize = new Size(660, 0), ForeColor = Color.FromArgb(71, 85, 105),
                Margin = new Padding(0, 0, 0, 20)
            });

            var states = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 2, BackColor = Color.White, Padding = new Padding(20), Margin = new Padding(0, 0, 0, 14) };
            states.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50));
            states.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50));
            AddState(states, "USB 发卡器", _readerState);
            AddState(states, "当前卡片", _cardState);
            shell.Controls.Add(states);

            var keys = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 2, BackColor = Color.White, Padding = new Padding(16), Margin = new Padding(0, 0, 0, 10) };
            keys.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50)); keys.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50));
            AddKey(keys, "默认读取密钥", _readKey, "FFFFFFFFFFFF");
            AddKey(keys, "目标写入密钥", _writeKey, TemplateKeyLabel);
            shell.Controls.Add(keys);

            _templateKeys.AutoSize = true;
            _templateKeys.MaximumSize = new Size(840, 0);
            _templateKeys.ForeColor = Color.FromArgb(100, 116, 139);
            _templateKeys.Margin = new Padding(2, 0, 0, 14);
            shell.Controls.Add(_templateKeys);

            var progress = new Panel { Dock = DockStyle.Top, Height = 112, BackColor = Color.FromArgb(15, 118, 110), Margin = new Padding(0, 0, 0, 14), Padding = new Padding(22) };
            progress.Controls.Add(new Label { Text = "本次已完成", AutoSize = true, ForeColor = Color.White, Location = new Point(22, 18) });
            _count.Text = "0 张";
            _count.AutoSize = true;
            _count.Font = new Font(Font.FontFamily, 24F, FontStyle.Bold);
            _count.ForeColor = Color.White;
            _count.Location = new Point(18, 46);
            progress.Controls.Add(_count);
            _summary.AutoSize = true; _summary.ForeColor = Color.White; _summary.Location = new Point(190, 58);
            progress.Controls.Add(_summary); UpdateSummary();
            shell.Controls.Add(progress);

            _log.Dock = DockStyle.Fill; _log.View = View.Details; _log.FullRowSelect = true; _log.GridLines = true;
            _log.HideSelection = false;
            _log.Columns.Add("序号", 54); _log.Columns.Add("时间", 84); _log.Columns.Add("卡号 UID", 150);
            _log.Columns.Add("结果", 100); _log.Columns.Add("说明", 430);
            shell.Controls.Add(_log);

            _message.Dock = DockStyle.Fill;
            _message.Padding = new Padding(16, 8, 16, 8);
            _message.BackColor = Color.White;
            _message.ForeColor = Color.FromArgb(51, 65, 85);
            _message.Text = "请连接 ACR122U，然后点击“开始批量初始化”。";
            _message.TextAlign = ContentAlignment.MiddleLeft;
            _message.AutoEllipsis = true;
            shell.Controls.Add(_message);

            _primary.Text = "开始批量初始化";
            _primary.Height = 52;
            _primary.Dock = DockStyle.Bottom;
            _primary.FlatStyle = FlatStyle.Flat;
            _primary.FlatAppearance.BorderSize = 0;
            _primary.BackColor = Color.FromArgb(3, 105, 161);
            _primary.ForeColor = Color.White;
            _primary.Font = new Font(Font.FontFamily, 11F, FontStyle.Bold);
            _primary.Cursor = Cursors.Hand;
            _primary.Click += delegate { Toggle(); };
            shell.Controls.Add(_primary);

            _timer.Interval = 200;
            _timer.Tick += delegate { TickCards(); };
            _timer.Start();
            FormClosed += delegate { _timer.Stop(); _timer.Dispose(); };
            RefreshReader();
            ShowTemplateKeys();
        }

        private static void AddKey(TableLayoutPanel panel, string caption, TextBox input, string defaultValue)
        {
            var cell = new TableLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, RowCount = 2, Margin = new Padding(0, 0, 12, 0) };
            cell.Controls.Add(new Label { Text = caption, AutoSize = true, ForeColor = Color.FromArgb(71, 85, 105) });
            input.Text = defaultValue;
            input.PasswordChar = '\0';
            input.UseSystemPasswordChar = false;
            input.MaxLength = 40;
            input.Dock = DockStyle.Top;
            input.Font = new Font("Consolas", 11F);
            cell.Controls.Add(input); panel.Controls.Add(cell);
        }

        private static void AddState(TableLayoutPanel panel, string caption, Label value)
        {
            var cell = new Panel { Dock = DockStyle.Fill, Height = 72, Margin = new Padding(0, 0, 12, 0) };
            cell.Controls.Add(new Label { Text = caption, AutoSize = true, ForeColor = Color.FromArgb(100, 116, 139), Location = new Point(0, 2) });
            value.Text = "检测中…";
            value.AutoSize = true;
            value.Font = new Font("Microsoft YaHei UI", 11F, FontStyle.Bold);
            value.ForeColor = Color.FromArgb(19, 78, 74);
            value.Location = new Point(0, 30);
            cell.Controls.Add(value);
            panel.Controls.Add(cell);
        }

        /** 模板只从 DPAPI 读一次；每 200ms 重读会明显拖慢放卡响应。 */
        private CardProfileSet BaseProfiles
        {
            get
            {
                if (_baseProfiles == null) _baseProfiles = CardProfiles.Load(_profilePath);
                return _baseProfiles;
            }
        }

        /** 把内置模板每个扇区的 A/B 密钥按分组展示；密钥只从本机 DPAPI 模板读取，不写进源码或日志。 */
        private void ShowTemplateKeys()
        {
            try
            {
                var profiles = BaseProfiles;
                var groups = new Dictionary<string, List<int>>(StringComparer.OrdinalIgnoreCase);
                for (var sector = 0; sector < 16; sector++)
                {
                    var trailer = profiles.Initialized.Block(sector * 4 + 3);
                    var signature = CardProfiles.Hex(trailer.Take(6).ToArray()) + " / " + CardProfiles.Hex(trailer.Skip(10).Take(6).ToArray());
                    if (!groups.ContainsKey(signature)) groups[signature] = new List<int>();
                    groups[signature].Add(sector);
                }
                var parts = groups.Select(pair => "扇区 " + CompressRanges(pair.Value) + "：A " + pair.Key.Split(new[] { " / " }, StringSplitOptions.None)[0] + "，B " + pair.Key.Split(new[] { " / " }, StringSplitOptions.None)[1]);
                _templateKeys.Text = "内置模板密钥（初始化时逐扇区写入，只读）：" + String.Join("；", parts.ToArray());
            }
            catch (Exception exception)
            {
                _templateKeys.Text = "内置模板密钥读取失败：" + exception.Message;
            }
        }

        private static string CompressRanges(List<int> sectors)
        {
            sectors.Sort();
            var parts = new List<string>();
            var start = sectors[0];
            var previous = start;
            for (var index = 1; index <= sectors.Count; index++)
            {
                var current = index < sectors.Count ? sectors[index] : -99;
                if (current == previous + 1) { previous = current; continue; }
                parts.Add(start == previous ? start.ToString() : start + "-" + previous);
                start = current; previous = current;
            }
            return String.Join("、", parts.ToArray());
        }

        private void Toggle()
        {
            var useTemplate = UseTemplateKey(_writeKey.Text);
            if (!_running && (!ValidKey(_readKey.Text) || (!useTemplate && !ValidKey(_writeKey.Text))))
            {
                _message.Text = "读取密钥必须是12位十六进制；目标写入密钥留空或保持“" + TemplateKeyLabel + "”表示使用内置模板，也可填12位十六进制。";
                return;
            }
            _running = !_running;
            _primary.Text = _running ? "停止批量初始化" : "开始批量初始化";
            _primary.BackColor = _running ? Color.FromArgb(71, 85, 105) : Color.FromArgb(3, 105, 161);
            _message.Text = _running ? "请放入第 1 张未加密空白卡。" : "已暂停，可继续本次批量。";
        }

        private void RefreshReader()
        {
            var ready = CardReader.HasAcr122();
            _readerState.Text = ready ? "ACR122U 已连接" : "未检测到 ACR122U";
            _readerState.ForeColor = ready ? Color.FromArgb(15, 118, 110) : Color.FromArgb(185, 28, 28);
        }

        private void TickCards()
        {
            RefreshReader();
            if (!_running || _busy || !CardReader.HasAcr122()) return;
            // 等取卡阶段只做“卡还在不在”的轻量检查：不读块、不加载模板，拿起后下一轮立刻可放新卡。
            if (_waitForRemoval)
            {
                if (CardReader.HasCardPresent()) return;
                _waitForRemoval = false;
                _cardState.Text = "等待下一张空白卡";
                _message.Text = "请放入第 " + (_completed + 1) + " 张未加密空白卡。";
                return;
            }
            if (!CardReader.HasCardPresent())
            {
                // 没放卡时不进读取流程，避免每 200ms 抛一次 PC/SC 异常。
                _cardState.Text = "未放卡";
                _message.Text = "请放入第 " + (_completed + 1) + " 张卡。";
                return;
            }
            _busy = true;
            var readKey = _readKey.Text.Trim().ToUpperInvariant();
            var writeKey = _writeKey.Text.Trim().ToUpperInvariant();
            var useTemplate = UseTemplateKey(writeKey);
            Task.Factory.StartNew(delegate
            {
                try
                {
                    var profiles = BaseProfiles;
                    var effective = useTemplate ? profiles : CardProfiles.WithUniformTargetKey(profiles, writeKey);
                    var inspection = CardReader.Inspect(effective, readKey);
                    var wrote = inspection.State == PropertyCardState.UnencryptedBlank;
                    if (wrote)
                        inspection = useTemplate
                            ? CardReader.InitializeBlank(profiles)
                            : CardReader.InitializeBlank(profiles, readKey, writeKey);
                    return new CardWorkResult { Inspection = inspection, Wrote = wrote };
                }
                catch (Exception exception) { return new CardWorkResult { Error = exception.Message }; }
            }).ContinueWith(task => BeginInvoke((Action)delegate
            {
                _busy = false;
                var result = task.Result;
                if (result.Error != null)
                {
                    var noCard = result.Error.IndexOf("放到 ACR122U", StringComparison.OrdinalIgnoreCase) >= 0;
                    if (_waitForRemoval && noCard)
                    {
                        _waitForRemoval = false;
                        _cardState.Text = "等待下一张空白卡";
                        _message.Text = "请放入第 " + (_completed + 1) + " 张未加密空白卡。";
                    }
                    else if (!_waitForRemoval && noCard)
                    {
                        _cardState.Text = "未放卡";
                        _message.Text = "请放入第 " + (_completed + 1) + " 张卡。";
                    }
                    else if (!_waitForRemoval)
                    {
                        // 一次放卡只记一条失败：保持等待取卡，避免同一张卡每 0.7 秒重复刷屏。
                        _waitForRemoval = true;
                        _cardState.Text = "处理失败，请取走";
                        _message.Text = result.Error;
                        _failed++; AddLog("", "失败", result.Error); UpdateSummary();
                        BeepFailure();
                    }
                    return;
                }
                if (result.WaitOnly)
                {
                    _cardState.Text = "初始化完成，请取走";
                    return;
                }
                if (result.Inspection.State == PropertyCardState.Initialized && result.Wrote)
                {
                    _completed++;
                    _count.Text = _completed + " 张";
                    _cardState.Text = "本小区初始卡";
                    _message.Text = "第 " + _completed + " 张已加密并整卡回读通过，请取走卡片。";
                    _waitForRemoval = true;
                    AddLog(result.Inspection.Uid, "初始化成功", "整卡回读通过"); UpdateSummary();
                    BeepSuccess();
                }
                else
                {
                    _cardState.Text = result.Inspection.Message;
                    _message.Text = result.Inspection.State == PropertyCardState.Initialized
                        ? "这张卡已经是本小区初始卡，本次未重复写入。请取走后放入空白卡。"
                        : result.Inspection.State == PropertyCardState.Authorized
                        ? "这是已发卡的有效卡，不会重新初始化。请取走后放入空白卡。"
                        : "这张卡不是可初始化的未加密空白卡，已停止写入。";
                    _waitForRemoval = true;
                    if (result.Inspection.State == PropertyCardState.Initialized) _alreadyInitialized++;
                    else if (result.Inspection.State == PropertyCardState.Authorized) _alreadyAuthorized++;
                    else _rejected++;
                    AddLog(result.Inspection.Uid, result.Inspection.State == PropertyCardState.Initialized ? "已初始化" : result.Inspection.State == PropertyCardState.Authorized ? "已授权" : "拒绝", result.Inspection.Message);
                    UpdateSummary();
                    BeepFailure();
                }
            }));
        }

        private static bool UseTemplateKey(string value)
        {
            var text = (value ?? "").Trim();
            return text.Length == 0 || text == TemplateKeyLabel || text.IndexOf("内置模板", StringComparison.Ordinal) >= 0;
        }

        private static bool ValidKey(string value) { return Regex.IsMatch((value ?? "").Trim(), "^[0-9A-Fa-f]{12}$"); }

        private void UpdateSummary()
        {
            _summary.Text = "唯一UID " + _seen.Count + "  · 新完成 " + _completed + "  · 已初始化 " + _alreadyInitialized + "  · 已授权 " + _alreadyAuthorized + "  · 拒绝 " + _rejected + "  · 失败 " + _failed;
        }

        private void AddLog(string uid, string result, string detail)
        {
            uid = uid ?? "";
            if (!String.IsNullOrEmpty(uid) && !_seen.Add(uid)) detail += "（本次已处理过该UID）";
            var now = DateTime.Now;
            _serial += 1;
            var item = new ListViewItem(new[] { _serial.ToString(), now.ToString("HH:mm:ss"), uid, result, detail });
            item.ForeColor = ResultColor(result);
            _log.Items.Insert(0, item);
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(_logPath));
                if (!File.Exists(_logPath)) File.AppendAllText(_logPath, "time,uid,result,detail\r\n", new UTF8Encoding(true));
                File.AppendAllText(_logPath, Csv(now.ToString("yyyy-MM-dd HH:mm:ss")) + "," + Csv(uid) + "," + Csv(result) + "," + Csv(detail) + "\r\n", Encoding.UTF8);
            }
            catch (Exception exception) { _message.Text = "卡片处理已完成，但日志保存失败：" + exception.Message; }
        }

        private static Color ResultColor(string result)
        {
            if (result == "初始化成功") return Color.FromArgb(15, 118, 110);
            if (result == "失败" || result == "拒绝") return Color.FromArgb(185, 28, 28);
            if (result == "已初始化" || result == "已授权") return Color.FromArgb(180, 83, 9);
            return Color.FromArgb(51, 65, 85);
        }

        [DllImport("kernel32.dll")]
        private static extern bool Beep(int frequency, int duration);

        [DllImport("user32.dll")]
        private static extern bool MessageBeep(uint uType);

        private static readonly Dictionary<string, SoundPlayer> Sounds = new Dictionary<string, SoundPlayer>();

        /**
         * 用内存 WAV 播提示音：不依赖主板蜂鸣器，也不会出现 Beep 返回成功却没有声音。
         * 播放失败时退回 Beep / 系统提示音。
         */
        private static void PlayTones(int[] frequencies, int durationMs, int gapMs)
        {
            var key = String.Join("-", frequencies.Select(value => value.ToString()).ToArray()) + "|" + durationMs + "|" + gapMs;
            SoundPlayer player;
            if (!Sounds.TryGetValue(key, out player))
            {
                player = new SoundPlayer(BuildWave(frequencies, durationMs, gapMs));
                Sounds[key] = player;
            }
            try { player.Play(); }
            catch
            {
                try { if (!Beep(frequencies[0], durationMs)) MessageBeep(0x00000040); }
                catch { try { MessageBeep(0x00000040); } catch { } }
            }
        }

        private static Stream BuildWave(int[] frequencies, int durationMs, int gapMs)
        {
            const int sampleRate = 22050;
            var toneSamples = durationMs * sampleRate / 1000;
            var gapSamples = gapMs * sampleRate / 1000;
            var writer = new BinaryWriter(new MemoryStream());
            var dataBytes = frequencies.Length * (toneSamples + gapSamples) * 2;
            writer.Write(new[] { (byte)'R', (byte)'I', (byte)'F', (byte)'F' });
            writer.Write(36 + dataBytes);
            writer.Write(new[] { (byte)'W', (byte)'A', (byte)'V', (byte)'E' });
            writer.Write(new[] { (byte)'f', (byte)'m', (byte)'t', (byte)' ' });
            writer.Write(16); writer.Write((short)1); writer.Write((short)1);
            writer.Write(sampleRate); writer.Write(sampleRate * 2); writer.Write((short)2); writer.Write((short)16);
            writer.Write(new[] { (byte)'d', (byte)'a', (byte)'t', (byte)'a' }); writer.Write(dataBytes);
            var fade = Math.Max(1, Math.Min(toneSamples / 8, 120));
            foreach (var frequency in frequencies)
            {
                for (var index = 0; index < toneSamples; index++)
                {
                    var envelope = 1.0;
                    if (index < fade) envelope = (double)index / fade;
                    else if (index > toneSamples - fade) envelope = (double)(toneSamples - index) / fade;
                    var value = (short)(Math.Sin(2 * Math.PI * frequency * index / sampleRate) * 13000 * envelope);
                    writer.Write(value);
                }
                for (var index = 0; index < gapSamples; index++) writer.Write((short)0);
            }
            writer.Flush();
            var stream = (MemoryStream)writer.BaseStream;
            stream.Position = 0;
            return stream;
        }

        /** 成功一声；失败/拒绝两声，声音在后台播放，不阻塞卡片处理。 */
        private static void BeepSuccess()
        {
            Task.Factory.StartNew(delegate { PlayTones(new[] { 2500 }, 140, 0); });
        }

        private static void BeepFailure()
        {
            Task.Factory.StartNew(delegate { PlayTones(new[] { 1000, 1000 }, 160, 90); });
        }

        private static string Csv(string value) { return "\"" + (value ?? "").Replace("\"", "\"\"") + "\""; }

        private sealed class CardWorkResult
        {
            public CardInspection Inspection { get; set; }
            public bool WaitOnly { get; set; }
            public bool Wrote { get; set; }
            public string Error { get; set; }
        }
    }
}
