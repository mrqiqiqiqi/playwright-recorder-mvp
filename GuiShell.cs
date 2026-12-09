// 数字员工蒸馏器 · GUI 薄壳（T-26 · ADR-001：WinForms 薄壳 + Node 单文件）
// 产品名、企业名称、支持信息、本机数据目录名不写死在代码里：取自程序目录的 branding.json（样例见 branding.example.json）
// 编译：build-gui.bat（Windows 自带 csc.exe，/target:winexe 双击无控制台窗口；C# 5 语法）
// 界面：头部（产品名 + 一句话说明）/ 步骤条（① 录制 ② 上传，按状态着色）/
//       页签「录制」（操作区 + 运行状态 + 页脚）/「Windmill 构建」（WebView2 内嵌 Windmill，上传后自动切过去并预填提示词）/
//       操作区（主按钮「开始录制」+ 停止并保存 / 上传脚本；整理脚本是录制后的自动动作，失败才显示「重新整理脚本」）/
//       运行状态卡片（✓ ✗ 着色）/
//       页脚（脚本保存位置可打开、Windmill 配置状态与「设置」入口）。
// 面向业务同事：界面与状态区不出现「伴生采集 / 重放 / 三件套」等内部术语；技术细节留在命令行模式。
// 业务逻辑全部委托 Node（本文件不含流程逻辑）：
//   node recorder.js --gui <check|record|stop>          录制主流程（recorder.js 零改动）
//   node enrich-gui.js --gui [--since <ms>] [--upload]  录制后完善脚本（采集页面信息）→ 上传检查 / 真实上传
//   node upload.js --config --show                      读取 Windmill 配置（页脚显示，不含 token）
//   node upload.js --config --stdin                     保存配置：JSON 走 stdin，token 不进命令行
// T-27 · 零环境开箱即用：Node 为包内 runtime\node.exe；启动即自检（--gui check）。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Text;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

public class GuiShell : Form
{
    private readonly string projectDir;
    private readonly string recorderJs;
    private readonly string enrichGuiJs;
    private readonly string uploadJs;
    private readonly string nodeExe;

    private PillButton btnRecord;
    private PillButton btnStop;
    private LinkLabel linkRetry;
    private SegmentedTabs segment;
    private Panel recordPage;
    private Panel windmillPage;
    private WebView2 webView;
    private string windmillBase = "";
    private string windmillWorkspace = "";
    private string windmillEmail = "";
    private string windmillPassword = "";
    private LinkLabel linkSwitchWs;
    private Panel actionsPanel;
    private Panel footPanel;
    private string lastSpecName = "";     // 最近一次整理的脚本文件名（处理的脚本：rec-….js）
    private string lastRemotePath = "";   // 最近一次投递到 Windmill 的录制路径（u/<用户>/recordings/<名字>）
    private string pendingPrompt = null;  // 等页面加载完成后要填入对话框的提示词
    private bool organizeFailed = false;  // 自动整理脚本是否失败（用于步骤条着色）
    private int retryMode = 0;            // 卡片右上角链接的动作：0=重新整理脚本；1=重试上传（登录成功后自动续传）
    private bool webReady = false;
    private StepStrip steps;
    private RichTextBox status;
    private Label lblDir;
    private Label lblWindmill;
    private LinkLabel linkFolder;
    private LinkLabel linkConfig;

    private volatile Process worker;   // 当前占位进程（自检 / 录制 / 完善上传链），null = 空闲
    private string workerKind;         // "check" | "record" | "chain"（仅 UI 线程读写）
    private int chainStage;            // 链路类型：0 = 完善脚本（含上传检查），1 = 真实上传
    private long recordStartedMs;      // 本次录制进程的启动时刻（epoch ms），用于只接受本次新产物
    private bool checkSawSummary;
    private bool checkSawProblem;
    private string scriptDir;

    private static readonly Color ClrText = Color.FromArgb(31, 41, 55);
    private static readonly Color ClrMuted = Color.FromArgb(107, 114, 128);
    private static readonly Color ClrOk = Color.FromArgb(34, 139, 72);
    private static readonly Color ClrErr = Color.FromArgb(206, 52, 52);
    private static readonly Color ClrWarn = Color.FromArgb(178, 106, 16);
    private static readonly Color ClrAccent = Color.FromArgb(47, 111, 219);
    private static readonly Color ClrAccentHover = Color.FromArgb(37, 95, 197);
    private static readonly Color ClrAccentDown = Color.FromArgb(30, 80, 170);
    private static readonly Color ClrBg = Color.FromArgb(243, 244, 246);
    private static readonly Color ClrBorder = Color.FromArgb(229, 231, 235);
    private static readonly Color ClrDisabled = Color.FromArgb(191, 199, 212);

    public GuiShell()
    {
        projectDir = AppDomain.CurrentDomain.BaseDirectory;
        recorderJs = Path.Combine(projectDir, "recorder.js");
        enrichGuiJs = Path.Combine(projectDir, "enrich-gui.js");
        uploadJs = Path.Combine(projectDir, "upload.js");
        nodeExe = Path.Combine(projectDir, "runtime", "node.exe");

        Text = Brand("appName", "数字员工蒸馏器");
        Icon = MakeIcon();
        FormBorderStyle = FormBorderStyle.Sizable;
        MaximizeBox = true;
        MinimumSize = new Size(780, 560);
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.None;
        BackColor = ClrBg;
        ClientSize = new Size(920, 640);
        Font = new Font("Microsoft YaHei UI", 9.5F);

        // ---- 顶栏：分段式页签 ----
        Panel header = new Panel();
        header.Dock = DockStyle.Top;
        header.Height = 56;
        header.BackColor = ClrBg;
        segment = new SegmentedTabs(new string[] { "录制", "流程固化" });
        segment.Location = new Point(20, 11);
        segment.SelectedChanged += new EventHandler(OnSegmentChanged);
        header.Controls.Add(segment);

        // ---- 内容区：两页叠放，切换 Visible ----
        Panel content = new Panel();
        content.Dock = DockStyle.Fill;
        content.BackColor = ClrBg;
        content.Padding = new Padding(20, 0, 20, 10);
        // Fill 控件必须先于 Top 控件加入：WinForms 按加入顺序的倒序分配停靠区域，Fill 最后拿剩余空间
        Controls.Add(content);
        Controls.Add(header);
        recordPage = new Panel();
        recordPage.Dock = DockStyle.Fill;
        recordPage.BackColor = ClrBg;
        content.Controls.Add(recordPage);
        BuildRecordPage(recordPage);
        windmillPage = new Panel();
        windmillPage.Dock = DockStyle.Fill;
        windmillPage.BackColor = Color.White;
        windmillPage.Visible = false;
        content.Controls.Add(windmillPage);
        BuildWindmillPage(windmillPage);
        ShowPage(0);

        SetBusy(false);
        AppendLine("正在检查运行环境…", ClrMuted);
        ReadScriptDir();
        RefreshWindmill();
        StartWorker(recorderJs, "--gui check", "check");
    }

    private void ShowPage(int index)
    {
        recordPage.Visible = index == 0;
        windmillPage.Visible = index == 1;
        segment.SelectedIndex = index;
    }

    private void OnSegmentChanged(object sender, EventArgs e)
    {
        ShowPage(segment.SelectedIndex);
    }

    private void BuildRecordPage(Panel host)
    {
        CardPanel card = new CardPanel();
        card.Dock = DockStyle.Fill;
        host.Controls.Add(card);
        Label cardTitle = new Label();
        cardTitle.Text = "运行状态";
        cardTitle.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Bold);
        cardTitle.ForeColor = ClrMuted;
        cardTitle.Location = new Point(18, 12);
        cardTitle.AutoSize = true;
        card.Controls.Add(cardTitle);
        linkRetry = MakeLink(card, "重新整理脚本", 0, 12);
        linkRetry.Anchor = AnchorStyles.Top | AnchorStyles.Right;
        linkRetry.LinkClicked += new LinkLabelLinkClickedEventHandler(OnRetry);
        linkRetry.Visible = false;
        Panel statusHost = new Panel();
        statusHost.Dock = DockStyle.Fill;
        statusHost.Padding = new Padding(18, 38, 18, 14);
        card.Controls.Add(statusHost);
        status = new RichTextBox();
        status.Dock = DockStyle.Fill;
        status.BorderStyle = BorderStyle.None;
        status.ReadOnly = true;
        status.BackColor = Color.White;
        status.ForeColor = ClrText;
        status.Font = new Font("Microsoft YaHei UI", 9.5F);
        status.DetectUrls = false;
        status.TabStop = false;
        statusHost.Controls.Add(status);

        Panel foot = new Panel();
        foot.Dock = DockStyle.Bottom;
        foot.Height = 86;
        foot.BackColor = ClrBg;
        host.Controls.Add(foot);
        footPanel = foot;
        Label l1 = new Label();
        l1.Text = "脚本保存位置";
        l1.AutoSize = true;
        l1.ForeColor = ClrMuted;
        l1.Location = new Point(2, 10);
        foot.Controls.Add(l1);
        lblDir = new Label();
        lblDir.AutoEllipsis = true;
        lblDir.ForeColor = ClrMuted;
        lblDir.Location = new Point(96, 10);
        lblDir.Size = new Size(600, 20);
        foot.Controls.Add(lblDir);
        linkFolder = MakeLink(foot, "打开文件夹", 760, 10);
        linkFolder.LinkClicked += new LinkLabelLinkClickedEventHandler(OnOpenFolder);
        lblWindmill = new Label();
        lblWindmill.AutoSize = true;
        lblWindmill.ForeColor = ClrMuted;
        lblWindmill.Location = new Point(2, 36);
        lblWindmill.Text = "流程平台：正在读取配置…";
        foot.Controls.Add(lblWindmill);
        linkConfig = MakeLink(foot, "设置", 200, 36);
        linkConfig.LinkClicked += new LinkLabelLinkClickedEventHandler(OnConfig);
        linkSwitchWs = MakeLink(foot, "切换工作区", 260, 36);
        linkSwitchWs.LinkClicked += new LinkLabelLinkClickedEventHandler(OnSwitchWorkspaceLink);
        Label support = new Label();
        support.Text = Brand("supportText", "IT部提供技术支持。使用过程出现兼容/异常请联系管理员。");
        support.AutoSize = true;
        support.ForeColor = Color.FromArgb(0x9C, 0xA3, 0xAF);
        support.Font = new Font("Microsoft YaHei UI", 8.5F);
        support.Location = new Point(2, 62);
        foot.Controls.Add(support);

        Panel actions = new Panel();
        actions.Dock = DockStyle.Top;
        actions.Height = 68;
        actions.BackColor = ClrBg;
        host.Controls.Add(actions);
        actionsPanel = actions;
        btnRecord = MakeButton(actions, "●  开始录制", 0, 10, 196, 44, true);
        btnStop = MakeButton(actions, "■  停止并保存", 208, 10, 150, 44, false);

        btnRecord.Click += new EventHandler(OnRecord);
        btnStop.Click += new EventHandler(OnStop);
        steps = new StepStrip();
        steps.Size = new Size(290, 44);
        steps.Location = new Point(590, 10); // LayoutAnchors 会按操作区宽度靠右对齐
        actions.Controls.Add(steps);
    }

    private void BuildWindmillPage(Panel host)
    {
        webView = new WebView2();
        webView.Dock = DockStyle.Fill;
        webView.DefaultBackgroundColor = Color.White;
        host.Controls.Add(webView);
    }

    private void PlaceFooterLinks()
    {
        linkConfig.Left = lblWindmill.Right + 12;
        linkSwitchWs.Left = linkConfig.Right + 14;
    }

    private LinkLabel MakeLink(Panel parent, string text, int x, int y)
    {
        LinkLabel l = new LinkLabel();
        l.Text = text;
        l.AutoSize = true;
        l.Location = new Point(x, y);
        l.LinkColor = ClrAccent;
        l.ActiveLinkColor = ClrAccentDown;
        l.LinkBehavior = LinkBehavior.HoverUnderline;
        l.Font = new Font("Microsoft YaHei UI", 9.5F);
        parent.Controls.Add(l);
        return l;
    }
    private PillButton MakeButton(Panel parent, string text, int x, int y, int w, int h, bool primary)
    {
        PillButton b = new PillButton(text, primary);
        b.Location = new Point(x, y);
        b.Size = new Size(w, h);
        parent.Controls.Add(b);
        return b;
    }
    // 忙碌时禁用「开始/完善/上传」；「停止并保存」只对录制进程开放
    private void SetBusy(bool busy)
    {
        btnRecord.Enabled = !busy;
        linkRetry.Enabled = !busy;
        btnStop.Enabled = busy && workerKind == "record";
    }

    // ---------- 操作 ----------

    private void OnRecord(object sender, EventArgs e)
    {
        recordStartedMs = UnixNowMs();
        steps.Reset();
        steps.Set(0, StepStrip.Active);
        linkRetry.Visible = false;
        organizeFailed = false;
        StartWorker(recorderJs, "--gui record", "record");
    }

    private void OnStop(object sender, EventArgs e)
    {
        RunDetached(recorderJs, "--gui stop", "正在停止录制并保存…");
    }

    private void ShowRetryUpload()
    {
        retryMode = 1;
        linkRetry.Text = "重试上传";
        linkRetry.Visible = true;
    }

    // 卡片右上角的重试链接：按失败类型分流（整理失败 → 重新整理；上传失败 → 重试上传）
    private void OnRetry(object sender, LinkLabelLinkClickedEventArgs e)
    {
        if (retryMode == 1) { StartUploadRetry(); return; }
        if (worker != null && !worker.HasExited) return;
        chainStage = 2;
        linkRetry.Visible = false;
        steps.Set(0, StepStrip.Active);
        StartChain(0, false, true);
    }

    // 重试上传：整理（若需要）→ 用内嵌页面登录态上传 → 打开 Windmill 构建
    private void StartUploadRetry()
    {
        if (worker != null && !worker.HasExited) return;
        if (lastSpecName.Length == 0) { AppendLine("还没有录制过脚本，请先录制。", ClrWarn); return; }
        chainStage = 2;
        linkRetry.Visible = false;
        steps.Set(1, StepStrip.Active);
        StartChain(0, false, true);
    }

    // 完善链：node enrich-gui.js --gui [--since <ms>] --organize-only | --upload
    // organizeOnly：只整理（采集 DOM 快照）不上传，之后由 UploadViaBrowser 用内嵌页面登录态上传
    private void StartChain(long sinceMs, bool upload, bool organizeOnly)
    {
        string args = "--gui";
        if (sinceMs > 0) args += " --since " + sinceMs;
        if (organizeOnly) args += " --organize-only";
        else if (upload) args += " --upload";
        StartWorker(enrichGuiJs, args, "chain");
    }

    // ---------- Windmill 配置（实例地址 / 工作区 / Token / 自动部署）----------

    private void OnConfig(object sender, LinkLabelLinkClickedEventArgs e)
    {
        ShowConfigDialog();
    }

    private void ShowConfigDialog()
    {
        string autoDeployS = "false";
        string outp, err;
        if (RunCapture(uploadJs, "--config --show", null, 15000, out outp, out err) == 0)
        {
            foreach (string raw in outp.Split(new char[] { '\n', '\r' }, StringSplitOptions.RemoveEmptyEntries))
            {
                if (raw.StartsWith("autoDeploy=true")) autoDeployS = "true";
            }
        }
        using (ConfigDialog dlg = new ConfigDialog(windmillBase, windmillWorkspace, windmillEmail, windmillPassword.Length > 0, autoDeployS == "true"))
        {
            if (dlg.ShowDialog(this) != DialogResult.OK) return;
            string b = dlg.txtBase.Text.Trim();
            string em = dlg.txtEmail.Text.Trim();
            string pw = dlg.txtPassword.Text.Trim();
            if (b.Length == 0 || em.Length == 0)
            {
                AppendLine("[错误] 实例地址和账号不能为空。", ClrErr);
                return;
            }
            windmillBase = b;
            windmillEmail = em;
            if (pw.Length > 0) windmillPassword = pw;
            if (windmillPassword.Length == 0)
            {
                AppendLine("[错误] 请填写流程平台登录密码。", ClrErr);
                return;
            }
            SaveLogin(windmillBase, windmillEmail, windmillWorkspace, windmillPassword);
            AppendLine("正在用新账号登录流程平台…", ClrMuted);
            PrepareWindmillAsync();
        }
    }
    private void RefreshWindmill()
    {
        ThreadPool.QueueUserWorkItem(new WaitCallback(delegate(object state)
        {
            string o, er;
            int c = RunCapture(uploadJs, "--config --show", null, 15000, out o, out er);
            bool configured = false;
            string ws = "";
            if (c == 0)
            {
                foreach (string raw in o.Split(new char[] { '\n', '\r' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    int eq = raw.IndexOf('=');
                    if (eq < 0) continue;
                    string k = raw.Substring(0, eq), v = raw.Substring(eq + 1);
                    if (k == "configured") configured = v == "true";
                    if (k == "workspace") ws = v;
                    if (k == "baseUrl" && v.Length > 0 && windmillBase.Length == 0) windmillBase = v;
                }
            }
            string text = configured ? ("流程平台：已配置" + (ws.Length > 0 ? " · 工作区 " + ws : "")) : "流程平台：未配置";
            try
            {
                BeginInvoke((Action)(delegate
                {
                    if (IsDisposed) return;
                    if (windmillEmail.Length == 0) lblWindmill.Text = text;
                    linkConfig.Text = configured ? "修改" : "设置";
                    PlaceFooterLinks();
                    if (windmillWorkspace.Length == 0) windmillWorkspace = ws;
                    if (webReady && webView.CoreWebView2 != null && string.IsNullOrEmpty(webView.CoreWebView2.Source) && windmillBase.Length > 0)
                        webView.CoreWebView2.Navigate(windmillBase);
                }));
            }
            catch { }
        }), null);
    }
    private void ReadScriptDir()
    {
        string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "PlaywrightScripts");
        try
        {
            string raw = File.ReadAllText(Path.Combine(projectDir, "config.json"), Encoding.UTF8);
            Match m = Regex.Match(raw, "\"SCRIPT_DIR\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"");
            if (m.Success)
            {
                string v = m.Groups[1].Value.Replace("\\\\", "\\").Replace("\\\"", "\"");
                v = v.Replace("%USERPROFILE%", Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
                dir = Path.IsPathRooted(v) ? v : Path.Combine(projectDir, v);
            }
        }
        catch { }
        scriptDir = dir;
        lblDir.Text = dir;
    }

    // ---------- 品牌与联系信息 ----------
    // 取值来自程序目录的 branding.json（不入库；样例见 branding.example.json），没有该文件或没有该字段时用缺省值。
    private static string Brand(string key, string fallback)
    {
        try
        {
            string raw = File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "branding.json"), Encoding.UTF8);
            Match m = Regex.Match(raw, "\"" + key + "\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"");
            if (!m.Success) return fallback;
            string v = m.Groups[1].Value.Replace("\\\\", "\\").Replace("\\\"", "\"").Trim();
            return v.Length > 0 ? v : fallback;
        }
        catch { return fallback; }
    }

    // 本机数据目录名（登录凭据、内嵌浏览器缓存）：来自 branding.json 的 dataDirName；含非法字符时用缺省值
    private static string DataDirName()
    {
        string v = Brand("dataDirName", "TaskRecorder");
        if (v.Length < 1 || v.Length > 64) return "TaskRecorder";
        foreach (char c in v)
        {
            if (!(char.IsLetterOrDigit(c) || c == '_' || c == '-' || c == '.')) return "TaskRecorder";
        }
        return v;
    }

    private void OnOpenFolder(object sender, LinkLabelLinkClickedEventArgs e)
    {
        try
        {
            Directory.CreateDirectory(scriptDir);
            Process.Start(new ProcessStartInfo("explorer.exe", "\"" + scriptDir + "\"") { UseShellExecute = true });
        }
        catch (Exception ex)
        {
            AppendStatus("[错误] 无法打开文件夹：" + ex.Message);
        }
    }

    private static string FirstLine(string s)
    {
        if (s == null) return "";
        string[] parts = s.Split(new char[] { '\n', '\r' }, StringSplitOptions.RemoveEmptyEntries);
        return parts.Length > 0 ? parts[0] : "";
    }

    // 同步运行 node 并收集全部输出（短命令：读取/保存配置）
    private int RunCapture(string script, string args, string stdinText, int timeoutMs, out string stdout, out string stderr)
    {
        stdout = ""; stderr = "";
        if (!File.Exists(script)) { stderr = "未找到 " + script; return 1; }
        if (!File.Exists(nodeExe)) { stderr = "未找到 runtime\\node.exe"; return 1; }

        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = nodeExe;
        psi.Arguments = "\"" + script + "\" " + args;
        psi.WorkingDirectory = projectDir;
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.RedirectStandardInput = stdinText != null;
        psi.StandardOutputEncoding = Encoding.UTF8;
        psi.StandardErrorEncoding = Encoding.UTF8;

        StringBuilder ob = new StringBuilder();
        StringBuilder eb = new StringBuilder();
        using (Process p = new Process())
        {
            p.StartInfo = psi;
            p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) lock (ob) { ob.AppendLine(e.Data); } };
            p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) lock (eb) { eb.AppendLine(e.Data); } };
            try { p.Start(); }
            catch (Exception ex) { stderr = ex.Message; return 1; }
            if (stdinText != null)
            {
                try { p.StandardInput.Write(stdinText); p.StandardInput.Close(); } catch { }
            }
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            if (!p.WaitForExit(timeoutMs))
            {
                try { p.Kill(); } catch { }
                stderr = "超时";
                return 1;
            }
            p.WaitForExit(); // 等异步输出读完
            stdout = ob.ToString();
            stderr = eb.ToString();
            return p.ExitCode;
        }
    }

    // 极简 JSON 字符串转义（值只含用户输入的地址/工作区/token）
    private static string JsonStr(string s)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append('"');
        foreach (char c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }

    // ---------- 子进程 ----------

    // 启动 node <script> <args> 并转发输出；CreateNoWindow 保证子进程零黑窗口
    private Process Spawn(string script, string args)
    {
        if (!File.Exists(script))
        {
            AppendStatus("[错误] 未找到 " + Path.GetFileName(script) + "，请勿移动程序目录。");
            return null;
        }
        if (!File.Exists(nodeExe))
        {
            AppendStatus("[错误] 未找到 runtime\\node.exe，程序目录不完整，请重新解压后重试。");
            return null;
        }

        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = nodeExe;
        psi.Arguments = "\"" + script + "\" " + args;
        psi.WorkingDirectory = projectDir;
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.StandardOutputEncoding = Encoding.UTF8;
        psi.StandardErrorEncoding = Encoding.UTF8;

        Process p = new Process();
        p.StartInfo = psi;
        p.OutputDataReceived += new DataReceivedEventHandler(OnChildLine);
        p.ErrorDataReceived += new DataReceivedEventHandler(OnChildLine);
        try { p.Start(); }
        catch (Exception ex)
        {
            AppendStatus("[错误] 启动 node 失败：" + ex.Message);
            return null;
        }
        p.BeginOutputReadLine();
        p.BeginErrorReadLine();
        return p;
    }

    // 占位进程：同一时刻只有一个（自检 / 录制 / 完善上传链），退出时复位按钮态
    private void StartWorker(string script, string args, string kind)
    {
        if (worker != null && !worker.HasExited)
        {
            AppendStatus("有任务正在进行中，请稍候…");
            return;
        }
        if (kind == "check") { checkSawSummary = false; checkSawProblem = false; }
        if (kind == "record") AppendStatus("正在启动浏览器…");
        Process p = Spawn(script, args);
        if (p == null)
        {
            if (kind == "check") AppendStatus("[错误] 自检未能启动，请重新解压程序后重试。");
            return;
        }
        worker = p;
        workerKind = kind;
        SetBusy(true);
        p.Exited += new EventHandler(OnWorkerExited);
        p.EnableRaisingEvents = true;
        // 竞态兜底：进程在挂事件前就退出（如 node 缺失、参数错误）
        if (p.HasExited) OnWorkerExited(p, EventArgs.Empty);
    }

    // 非占位进程（如 stop 指令）：只转发输出，不改变按钮态
    private void RunDetached(string script, string args, string statusLine)
    {
        AppendStatus(statusLine);
        Spawn(script, args);
    }

    // 占位进程退出（正常保存 / 报错 / 强退）→ 复位按钮态与步骤条；录制进程退出后自动接完善链
    private void OnWorkerExited(object sender, EventArgs e)
    {
        Process p = sender as Process;
        if (p == null || p != worker) return; // 非占位进程（如 stop 指令）退出不影响按钮态
        int code = -1;
        try { code = p.ExitCode; } catch { }
        long since = recordStartedMs;
        int stage = chainStage;
        try
        {
            if (!IsDisposed && IsHandleCreated)
            {
                BeginInvoke((Action)(delegate
                {
                    if (p != worker) return; // 已被处理（竞态兜底的二次调用）
                    string kind = workerKind;
                    worker = null;
                    workerKind = null;
                    SetBusy(false);
                    if (kind == "check")
                    {
                        if (!checkSawSummary && !checkSawProblem)
                            AppendLine("✗ 运行环境检查未完成，请重新解压程序后再试。", ClrErr);
                    }
                    else if (kind == "record")
                    {
                        // 录制进程已退出 → 自动整理脚本（采集页面 DOM 快照），再用内嵌页面的登录态上传；只认本次新产物
                        chainStage = 2;
                        steps.Set(1, StepStrip.Active);
                        StartChain(since, false, true);
                    }
                    else if (kind == "chain")
                    {
                        bool ok = code == 0;
                        steps.Set(0, organizeFailed ? StepStrip.Failed : StepStrip.Done);
                        if (stage == 2)
                        {
                            if (ok && lastSpecName.Length > 0) UploadViaBrowser();
                            else { steps.Set(1, StepStrip.Failed); ShowRetryUpload(); }
                        }
                        else if (stage == 1)
                        {
                            steps.Set(1, ok ? StepStrip.Done : StepStrip.Failed);
                            if (ok && lastRemotePath.Length > 0) OpenWindmillWithPrompt();
                        }
                        else
                        {
                            steps.Set(0, ok ? StepStrip.Done : StepStrip.Failed);
                            linkRetry.Text = "重新整理脚本";
                            retryMode = 0;
                            linkRetry.Visible = !ok;
                        }
                    }
                }));
            }
        }
        catch { /* 窗口已关闭，忽略 */ }
    }

    private static long UnixNowMs()
    {
        return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
    }

    // ---------- 状态区 ----------

    private void OnChildLine(object sender, DataReceivedEventArgs e)
    {
        if (e.Data == null) return;
        string line = e.Data;
        if (line.StartsWith("[status] ")) line = line.Substring(9); // 剥协议前缀，只给人话
        if (workerKind == "chain")
        {
            Match m = Regex.Match(line, "(u/[A-Za-z0-9_-]+/recordings/[A-Za-z0-9_-]+)_dom");
            if (m.Success) lastRemotePath = m.Groups[1].Value;
            Match s = Regex.Match(line, @"处理的脚本：([^\s]+\.js)");
            if (s.Success) lastSpecName = s.Groups[1].Value;
            if (line.Contains("自动整理脚本失败")) organizeFailed = true;
        }
        AppendStatus(line);
    }

    // ---------- 「Windmill 构建」页签（WebView2）----------

    // 上传成功后：生成提示词 → 复制（兜底）→ 切到「Windmill 构建」→ 页面就绪后填入 Ask AI
    private void OpenWindmillWithPrompt()
    {
        string prompt = ComposePrompt();
        try { Clipboard.SetText(prompt); } catch { }
        AppendLine("已上传到流程平台，并切到「流程固化」。", ClrMuted);
        ShowPage(1);
        NavigateAndInject(prompt);
    }
    // 生成给 Windmill Ask AI 的提示词：把录制脚本和 DOM 快照的内容直接嵌进去（AI 不必再去 Windmill 读文件）
    private string ComposePrompt()
    {
        string path = lastRemotePath.Length > 0 ? lastRemotePath : "u/<用户名>/recordings/<录制名>";
        string extra = ""; // 业务说明由使用者在 Ask AI 输入框里“业务说明：”后补写
        // 读取 DOM 快照做概况（避免 AI 做无谓侦测）
        string domPath = NewestDomFile();
        string domText = "";
        try { domText = domPath == null ? "" : File.ReadAllText(domPath, Encoding.UTF8); } catch { }
        int stepTotal = Regex.Matches(domText, "\"step\"\\s*:").Count;
        int missingTotal = Regex.Matches(domText, "\"kind\"\\s*:\\s*\"missing\"").Count;
        int withTarget = Regex.Matches(domText, "\"selector\"\\s*:\\s*\"").Count; // 有定位目标（即带元素快照）的步
        StringBuilder sb = new StringBuilder();
        sb.AppendLine("请根据下面的录制构建自动化任务（Windmill 中已同步：脚本 " + path + "，DOM Resource " + path + "_dom）。");
        sb.AppendLine();
        sb.AppendLine("【业务说明】" + extra);
        sb.AppendLine();
        sb.AppendLine("【录制概况】共 " + stepTotal + " 步；带目标元素快照的 " + withTarget + " 步；未采集到的（missing）" + missingTotal + " 步——missing 步在生成的脚本里要加显式等待并标注“该步骤依据录制推断，待人工确认”。");
        sb.AppendLine("【怎么读这份 DOM 快照】它是 Playwright 的 aria 快照（AI 模式）。每步字段：selector = codegen 生成的定位表达式（运行时用它或等价的 role/name 定位）；targetYaml = 被操作元素本身；scopeYaml = 元素所在容器的局部快照；yaml = 页面级结构（深度 3，整页只保留一份，相同页面用 sameAsStep 引用）。[ref=eN] 只是本文档内的元素编号，运行时不可用，不要用 getByRef；直接依据 selector / role / name 写定位，不要再去探测页面。");
        sb.AppendLine();
        try
        {
            string specPath = Path.Combine(scriptDir, lastSpecName);
            sb.AppendLine("【录制脚本：Playwright 原始录制，仅表示操作意图与顺序，禁止原样部署】");
            sb.AppendLine(File.ReadAllText(specPath, Encoding.UTF8));
            sb.AppendLine();
        }
        catch { }
        try
        {
            string dom = domText;
            sb.AppendLine("【DOM 快照：页面结构真相，每步含 selector / ref / targetYaml / scopeYaml / yaml（见上面的字段说明）】");
            if (dom.Length > 200000)
            {
                sb.AppendLine(dom.Substring(0, 200000));
                sb.AppendLine("…（DOM 快照过长已截断，完整内容见 Resource " + path + "_dom）");
            }
            else sb.AppendLine(dom);
        }
        catch { }
        return sb.ToString();
    }
    private async void NavigateAndInject(string prompt)
    {
        try
        {
            if (webView.CoreWebView2 == null) { pendingPrompt = prompt; return; }
            string target = windmillBase.Length > 0 ? windmillBase : "about:blank";
            if (!webView.CoreWebView2.Source.StartsWith(target))
            {
                webView.CoreWebView2.Navigate(target);
                await InjectWhenReady(prompt);
                return;
            }
            await InjectWhenReady(prompt);
        }
        catch (Exception ex)
        {
            AppendLine("[提示] 自动填入对话框失败：" + ex.Message + "（提示词已复制，可直接粘贴）", ClrWarn);
        }
    }

    // 在 Windmill 首页把提示词填进 Ask AI 输入框（实测：<textarea placeholder="Ask about this workspace, or describe what to build…">）
    // 返回 ok / no-input；quiet=true 时不打印结果（轮询期间）
    private async Task<string> InjectPrompt(string prompt, bool quiet)
    {
        string js = "(function(){var t=" + JsonStr(prompt) + ";" +
            "function vis(el){var r=el.getBoundingClientRect();return r.width>40&&r.height>10&&getComputedStyle(el).visibility!=='hidden';}" +
            "var ta=Array.prototype.slice.call(document.querySelectorAll('textarea')).filter(vis);" +
            "var el=ta.filter(function(e){return /^Ask about/i.test(e.placeholder||'');})[0]||ta[ta.length-1];" +
            "if(!el){var ce=Array.prototype.slice.call(document.querySelectorAll('[contenteditable=\"true\"]')).filter(function(e){return vis(e)&&e.id!=='home-search-input';});el=ce[ce.length-1];}" +
            "if(!el){return 'no-input';}el.focus();" +
            "if(el.isContentEditable){el.innerText=t;el.dispatchEvent(new InputEvent('input',{bubbles:true,data:t}));}" +
            "else{el.value=t;el.dispatchEvent(new Event('input',{bubbles:true}));}return 'ok';})()";
        string r = await webView.CoreWebView2.ExecuteScriptAsync(js);
        string v = r == null ? "" : r.Trim('"');
        if (quiet) return v;
        if (v == "ok") AppendLine("需求已填入流程平台的 AI 对话框，在“业务说明：”后补一句再发送。", ClrOk);
        else AppendLine("没找到 AI 对话输入框（内容已复制，可直接粘贴到流程平台的对话框）。", ClrWarn);
        return v;
    }

    // 页面导航后轮询注入：每 500ms 尝试一次，直到输入框出现（最多 ~20 秒）
    private async Task InjectWhenReady(string prompt)
    {
        for (int i = 0; i < 40; i++)
        {
            await Task.Delay(500);
            if (webView.CoreWebView2 == null) return;
            string src = webView.CoreWebView2.Source ?? "";
            if (src.Contains("/user/login") || src.Contains("/user/workspaces"))
            {
                AppendLine("流程平台页面还在登录 / 选择工作区：请在「流程固化」页签里完成登录，再点「重试上传」。（内容已复制）", ClrWarn);
                return;
            }
            string r = await InjectPrompt(prompt, true);
            if (r == "ok")
            {
                AppendLine("需求已填入流程平台的 AI 对话框，在“业务说明：”后补一句再发送。", ClrOk);
                return;
            }
        }
        AppendLine("没找到 AI 对话输入框（内容已复制，可直接粘贴到流程平台的对话框）。", ClrWarn);
    }
    // ---------- 通过内嵌页面的登录态上传（不需要 Token）----------

    private static string UnquoteJs(string raw)
    {
        if (string.IsNullOrEmpty(raw)) return "";
        string s = raw.Trim();
        if (s.Length >= 2 && s[0] == '"' && s[s.Length - 1] == '"') s = s.Substring(1, s.Length - 2);
        return s.Replace("\\\"", "\"").Replace("\\\\", "\\").Replace("\\n", "\n").Replace("\\r", "\r").Replace("\\t", "\t");
    }

    private async Task<string> Eval(string js)
    {
        if (webView.CoreWebView2 == null) return "";
        return UnquoteJs(await webView.CoreWebView2.ExecuteScriptAsync(js));
    }

    // 执行一个返回 Promise 的表达式：结果写入 window.__recorderResult 后轮询读取（部分 WebView2 版本不会等待 Promise）
    private async Task<string> EvalAsync(string promiseExpr)
    {
        await Eval("window.__recorderResult = undefined;");
        await Eval("(async function(){ try { window.__recorderResult = await (" + promiseExpr + "); } catch (e) { window.__recorderResult = 'err|' + e; } })()");
        for (int i = 0; i < 120; i++)
        {
            string v = await Eval("(window.__recorderResult === undefined) ? '' : String(window.__recorderResult)");
            if (v.Length > 0) return v;
            await Task.Delay(250);
        }
        return "";
    }

    private async Task<bool> WaitPageReady(int timeoutMs)
    {
        for (int i = 0; i < timeoutMs / 500; i++)
        {
            string st = await Eval("document.readyState + '|' + (location.pathname || '')");
            if (st.StartsWith("complete")) return true;
            await Task.Delay(500);
        }
        return false;
    }

    // Windmill 前端用 localStorage/sessionStorage 记住选中的工作区，URL 支持 ?workspace=<名字> 直接选定（实测）
    private string WindmillHomeUrl()
    {
        string b = windmillBase.TrimEnd('/');
        return windmillWorkspace.Length > 0 ? b + "/?workspace=" + Uri.EscapeDataString(windmillWorkspace) : b + "/";
    }

    private string NewestDomFile()
    {
        try
        {
            string[] files = Directory.GetFiles(scriptDir, "rec-*.dom.json");
            Array.Sort(files, StringComparer.Ordinal);
            return files.Length > 0 ? files[files.Length - 1] : null;
        }
        catch { return null; }
    }

    private async void UploadViaBrowser()
    {
        try
        {
            ShowPage(1);
            string specPath = Path.Combine(scriptDir, lastSpecName);
            string domPath = NewestDomFile();
            if (!File.Exists(specPath) || domPath == null || !File.Exists(domPath))
            {
                AppendLine("[错误] 找不到脚本或 DOM 快照文件，无法上传。", ClrErr);
                steps.Set(1, StepStrip.Failed);
                return;
            }
            if (webView.CoreWebView2 == null || windmillBase.Length == 0 || windmillWorkspace.Length == 0)
            {
                AppendLine("内嵌浏览器未就绪，或未配置流程平台地址 / 工作区：请点右下角「设置」填写。", ClrWarn);
                ShowRetryUpload();
                steps.Set(1, StepStrip.Failed);
                return;
            }
            string src = webView.CoreWebView2.Source ?? "";
            if (!src.StartsWith(windmillBase) || src.Contains("/user/workspaces")) webView.CoreWebView2.Navigate(WindmillHomeUrl());
            await WaitPageReady(15000);
            string here = await Eval("location.pathname || ''");
            if (here.Contains("/user/login") || here.Contains("/user/workspaces"))
            {
                AppendLine("请先点右下角「设置」确认流程平台账号密码；登录成功后会自动继续上传。", ClrWarn);
                ShowRetryUpload();
                steps.Set(1, StepStrip.Idle);
                return;
            }
            AppendLine("正在上传到流程平台…", ClrMuted);
            // 解析当前登录用户：whoami.username → 邮箱比对 users/list → 本人草稿 draft_users.username
            string user = await EvalAsync(
                "(async function(){try{var r=await fetch('/api/users/whoami',{credentials:'include'});if(!r.ok)return 'nologin|'+r.status;var j=await r.json();" +
                "var u=j&&(j.username||(j.user&&j.user.username));var email=(j&&j.email)||'';" +
                "if(!u&&email){var r2=await fetch('/api/w/" + windmillWorkspace + "/users/list',{credentials:'include'});if(r2.ok){var list=await r2.json();for(var i=0;i<list.length;i++){if(list[i].email===email){u=list[i].username;break;}}}}" +
                "if(!u){var r3=await fetch('/api/w/" + windmillWorkspace + "/drafts/list',{credentials:'include'});if(r3.ok){var d=await r3.json();for(var k=0;k<d.length;k++){if(d[k].mine&&d[k].draft_users&&d[k].draft_users.username){u=d[k].draft_users.username;break;}}}}" +
                "return (u?'user|':'nologin|')+(u||'')+'|'+email;}catch(e){return 'nologin|err|';}})()");
            string[] up = user.Split('|');
            if (up.Length < 2 || up[0] != "user" || up[1].Length == 0)
            {
                AppendLine("未能识别流程平台登录用户（" + user + "）。请点右下角「设置」确认账号密码；登录成功后会自动继续上传。", ClrWarn);
                ShowRetryUpload();
                steps.Set(1, StepStrip.Failed);
                return;
            }
            string baseName = Path.GetFileNameWithoutExtension(lastSpecName);
            string remotePath = "u/" + up[1] + "/recordings/" + baseName;
            string spec = File.ReadAllText(specPath, Encoding.UTF8);
            string dom = File.ReadAllText(domPath, Encoding.UTF8);
            string summary = "Playwright recording " + lastSpecName;
        string desc = "由 " + Brand("appName", "数字员工蒸馏器") + " 上传（内嵌页面登录态）";
            string js =
                "(async function(){try{" +
                "var p=" + JsonStr(remotePath) + ";var segs=p.split('/').map(encodeURIComponent).join('/');" +
                "var body={value:{path:p,summary:" + JsonStr(summary) + ",description:" + JsonStr(desc) + ",content:" + JsonStr(spec) + ",schema:'{\\\"type\\\":\\\"object\\\",\\\"properties\\\":{}}',language:'javascript',kind:'script'},force:true};" +
                "var r=await fetch('/api/w/" + windmillWorkspace + "/drafts/update/script/'+segs,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});var t1=await r.text();" +
                "if(!r.ok)return 'err|draft|'+r.status+'|'+t1.slice(0,200);" +
                "var r2=await fetch('/api/w/" + windmillWorkspace + "/resources/create?update_if_exists=true',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:p+'_dom',value:" + JsonStr(dom) + ",description:" + JsonStr("DOM 快照（伴生脚本 " + lastSpecName + "）") + ",resource_type:'json'})});var t2=await r2.text();" +
                "if(!r2.ok)return 'err|resource|'+r2.status+'|'+t2.slice(0,200);" +
                "return 'ok|'+p;}catch(e){return 'err|fetch|0|'+e;}})()";
            string res = await EvalAsync(js);
            string[] rp = res.Split('|');
            if (rp.Length >= 2 && rp[0] == "ok")
            {
                lastRemotePath = rp[1];
                steps.Set(1, StepStrip.Done);
                AppendLine("✓ 已上传：" + rp[1] + "（脚本草稿 + 页面快照）", ClrOk);
                OpenWindmillWithPrompt();
            }
            else
            {
                steps.Set(1, StepStrip.Failed);
                AppendLine("✗ 上传失败：" + res, ClrErr);
                AppendLine("回退指引：确认流程平台账号密码与工作区正确后重试；或改用命令行 node upload.js --config 配置 Token 后上传。", ClrWarn);
                ShowRetryUpload();
            }
        }
        catch (Exception ex)
        {
            steps.Set(1, StepStrip.Failed);
            AppendLine("[错误] 页面内上传异常：" + ex.Message, ClrErr);
            ShowRetryUpload();
        }
    }
    // ---------- Windmill 登录（客户端启动时自动完成，用户不看 Windmill 登录页）----------

    private string LoginFilePath()
    {
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), DataDirName(), "windmill-login.txt");
    }

    // 文件格式：baseUrl / email / workspace / DPAPI(CurrentUser) 加密后的密码（base64）
    private void LoadLogin()
    {
        try
        {
            if (!File.Exists(LoginFilePath())) return;
            string[] p = File.ReadAllLines(LoginFilePath(), Encoding.UTF8);
            if (p.Length > 0) windmillBase = p[0];
            if (p.Length > 1) windmillEmail = p[1];
            if (p.Length > 2) windmillWorkspace = p[2];
            if (p.Length > 3 && p[3].Length > 0)
                windmillPassword = Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(p[3]), null, DataProtectionScope.CurrentUser));
        }
        catch { }
    }

    private void SaveLogin(string baseUrl, string email, string workspace, string password)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(LoginFilePath()));
            string enc = password.Length > 0 ? Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(password), null, DataProtectionScope.CurrentUser)) : "";
            File.WriteAllLines(LoginFilePath(), new string[] { baseUrl, email, workspace, enc }, new UTF8Encoding(false));
        }
        catch { }
    }

    private sealed class WindmillLoginResult
    {
        public bool Ok;
        public string Error = "";
        public bool Network;            // 失败原因是网络（超时 / 证书 / 代理 / 域名解析），不是账号密码
        public List<Cookie> Cookies = new List<Cookie>();
        public List<KeyValuePair<string, string>> Workspaces = new List<KeyValuePair<string, string>>();
    }

    // 最里层异常的说明：HttpClient 外层只会报"发送请求时出错"，真正原因（超时 / 证书 / 代理 / 域名解析）在 InnerException 里
    private static string RootError(Exception ex)
    {
        Exception e = ex;
        while (e.InnerException != null) e = e.InnerException;
        return e.Message;
    }

    // 调 Windmill 登录接口拿 session cookie，并拉取该账号可用的工作区列表
    private async Task<WindmillLoginResult> WindmillLoginAsync(string baseUrl, string email, string password)
    {
        WindmillLoginResult r = new WindmillLoginResult();
        try
        {
            HttpClientHandler handler = new HttpClientHandler();
            handler.CookieContainer = new CookieContainer();
            handler.UseCookies = true;
            using (HttpClient http = new HttpClient(handler))
            {
                http.Timeout = TimeSpan.FromSeconds(20);
                string b = baseUrl.TrimEnd('/');
                string payload = "{" + JsonStr("email") + ":" + JsonStr(email) + "," + JsonStr("password") + ":" + JsonStr(password) + "}";
                HttpResponseMessage resp = await http.PostAsync(b + "/api/auth/login", new StringContent(payload, Encoding.UTF8, "application/json"));
                string body = await resp.Content.ReadAsStringAsync();
                if (!resp.IsSuccessStatusCode)
                {
                    r.Error = "HTTP " + (int)resp.StatusCode + " " + body.Substring(0, Math.Min(120, body.Length));
                    return r;
                }
                foreach (Cookie c in handler.CookieContainer.GetCookies(new Uri(b + "/"))) r.Cookies.Add(c);
                HttpResponseMessage wr = await http.GetAsync(b + "/api/workspaces/list");
                string wtext = await wr.Content.ReadAsStringAsync();
                if (!wr.IsSuccessStatusCode) { r.Error = "工作区列表 HTTP " + (int)wr.StatusCode; return r; }
                foreach (Match m in Regex.Matches(wtext, "\"id\"\\s*:\\s*\"([^\"]+)\""))
                {
                    string id = m.Groups[1].Value;
                    bool dup = false;
                    foreach (KeyValuePair<string, string> kv in r.Workspaces) if (kv.Key == id) dup = true;
                    if (!dup) r.Workspaces.Add(new KeyValuePair<string, string>(id, id));
                }
                r.Ok = true;
            }
        }
        catch (Exception ex)
        {
            r.Network = true;
            // 超时在 .NET Framework 里表现为"任务已取消"，翻译成用户能看懂的说法
            r.Error = ex is TaskCanceledException ? "连接超时（20 秒内无响应）" : RootError(ex);
        }
        return r;
    }

    private void InjectCookies(List<Cookie> cookies)
    {
        if (webView.CoreWebView2 == null || windmillBase.Length == 0) return;
        string host = new Uri(windmillBase).Host;
        foreach (Cookie c in cookies)
        {
            CoreWebView2Cookie wc = webView.CoreWebView2.CookieManager.CreateCookie(c.Name, c.Value, host, "/");
            wc.IsHttpOnly = true;
            webView.CoreWebView2.CookieManager.AddOrUpdateCookie(wc);
        }
    }

    private sealed class WorkspacePickerForm : Form
    {
        public string SelectedId = null;
        private ComboBox combo;
        private List<KeyValuePair<string, string>> list;
        public WorkspacePickerForm(List<KeyValuePair<string, string>> workspaces, string current)
        {
            list = workspaces;
            Text = "选择工作区";
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false; MinimizeBox = false; ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterParent;
            AutoScaleMode = AutoScaleMode.None;
            BackColor = Color.White;
            ClientSize = new Size(420, 176);
            Font = new Font("Microsoft YaHei UI", 9.5F);
            Label lbl = new Label();
            lbl.Text = "登录成功。请选择本次使用的工作区（下次会记住）：";
            lbl.AutoSize = true;
            lbl.Location = new Point(20, 20);
            Controls.Add(lbl);
            combo = new ComboBox();
            combo.DropDownStyle = ComboBoxStyle.DropDownList;
            combo.Location = new Point(22, 52);
            combo.Size = new Size(376, 26);
            int sel = 0;
            for (int i = 0; i < workspaces.Count; i++)
            {
                combo.Items.Add(workspaces[i].Key);
                if (workspaces[i].Key == current) sel = i;
            }
            if (combo.Items.Count > 0) combo.SelectedIndex = sel;
            Controls.Add(combo);
            Button ok = new Button(); ok.Text = "确定"; ok.Location = new Point(230, 120); ok.Size = new Size(80, 30); ok.DialogResult = DialogResult.OK;
            Button cancel = new Button(); cancel.Text = "取消"; cancel.Location = new Point(318, 120); cancel.Size = new Size(80, 30); cancel.DialogResult = DialogResult.Cancel;
            Controls.Add(ok); Controls.Add(cancel);
            AcceptButton = ok; CancelButton = cancel;
        }
        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (DialogResult == DialogResult.OK && combo.SelectedItem != null) SelectedId = combo.SelectedItem.ToString();
            base.OnFormClosing(e);
        }
    }

    // 启动时：登录 → 注入 cookie → 选工作区（已保存的直接用；只有一个的直接用；多个弹选择框）→ 打开首页
    private async Task PrepareWindmillAsync()
    {
        if (webView.CoreWebView2 == null) return;
        if (windmillBase.Length == 0 || windmillEmail.Length == 0 || windmillPassword.Length == 0)
        {
            if (windmillBase.Length > 0) webView.CoreWebView2.Navigate(WindmillHomeUrl());
            AppendLine("首次使用请点右下角「设置」填写流程平台地址、账号和密码，之后会自动登录。", ClrWarn);
            return;
        }
        AppendLine("正在登录流程平台（" + windmillEmail + "）…", ClrMuted);
        WindmillLoginResult lr = await WindmillLoginAsync(windmillBase, windmillEmail, windmillPassword);
        if (!lr.Ok)
        {
            AppendLine("✗ 登录流程平台失败：" + lr.Error + (lr.Network
                ? "。请确认本机能打开 " + windmillBase + "（网络 / 代理 / VPN），恢复后点「切换工作区」重试。"
                : "。请点右下角「设置」更新账号密码。"), ClrErr);
            webView.CoreWebView2.Navigate(windmillBase);
            return;
        }
        InjectCookies(lr.Cookies);
        if (lr.Workspaces.Count == 0)
        {
            AppendLine("✗ 该账号没有任何工作区权限。", ClrErr);
            return;
        }
        string ws = windmillWorkspace;
        bool found = false;
        foreach (KeyValuePair<string, string> kv in lr.Workspaces) if (kv.Key == ws) found = true;
        if (!found)
        {
            if (lr.Workspaces.Count == 1) ws = lr.Workspaces[0].Key;
            else
            {
                using (WorkspacePickerForm picker = new WorkspacePickerForm(lr.Workspaces, ws))
                {
                    if (picker.ShowDialog(this) != DialogResult.OK) { AppendLine("未选择工作区，可点「切换工作区」重试。", ClrWarn); return; }
                    ws = picker.SelectedId;
                }
            }
        }
        windmillWorkspace = ws;
        SaveLogin(windmillBase, windmillEmail, ws, windmillPassword);
        AppendLine("✓ 已登录流程平台：" + windmillEmail + "，工作区：" + ws + "。", ClrOk);
        if (retryMode == 1 && lastSpecName.Length > 0)
        {
            linkRetry.Visible = false;
            AppendLine("登录成功，自动继续上传…", ClrMuted);
            UploadViaBrowser();
            return;
        }
        try { lblWindmill.Text = "流程平台：已登录 " + windmillEmail + " · 工作区 " + ws; linkConfig.Text = "设置"; PlaceFooterLinks(); } catch { }
        webView.CoreWebView2.Navigate(WindmillHomeUrl());
    }

    private void OnSwitchWorkspaceLink(object sender, LinkLabelLinkClickedEventArgs e) { OnSwitchWorkspace(sender, e); }

    private async void OnSwitchWorkspace(object sender, EventArgs e)
    {
        if (webView.CoreWebView2 == null || windmillEmail.Length == 0) return;
        AppendLine("正在获取工作区列表…", ClrMuted);
        WindmillLoginResult lr = await WindmillLoginAsync(windmillBase, windmillEmail, windmillPassword);
        if (!lr.Ok || lr.Workspaces.Count == 0) { AppendLine("✗ 获取工作区列表失败：" + lr.Error, ClrErr); return; }
        InjectCookies(lr.Cookies);
        using (WorkspacePickerForm picker = new WorkspacePickerForm(lr.Workspaces, windmillWorkspace))
        {
            if (picker.ShowDialog(this) != DialogResult.OK) return;
            windmillWorkspace = picker.SelectedId;
        }
        SaveLogin(windmillBase, windmillEmail, windmillWorkspace, windmillPassword);
        AppendLine("✓ 已切换到工作区：" + windmillWorkspace, ClrOk);
        try { lblWindmill.Text = "流程平台：已登录 " + windmillEmail + " · 工作区 " + windmillWorkspace; PlaceFooterLinks(); } catch { }
        webView.CoreWebView2.Navigate(WindmillHomeUrl());
    }

    // 窗口尺寸确定后再做右锚定布局（构造时父容器尺寸未定，提前设置 Anchor 会把控件推到很远的位置）
    private void LayoutAnchors()
    {
        if (actionsPanel != null && steps != null)
        {
            steps.Left = actionsPanel.ClientSize.Width - steps.Width;
            steps.Anchor = AnchorStyles.Top | AnchorStyles.Right;
        }
        if (footPanel != null)
        {
            linkFolder.Left = footPanel.ClientSize.Width - linkFolder.Width;
            linkFolder.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            lblDir.Width = Math.Max(120, linkFolder.Left - 8 - lblDir.Left);
            lblDir.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
        }
    }

    protected override void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        LayoutAnchors();
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        try
        {
            // 用户数据目录固定：在客户端里登录一次 Windmill 后 cookie 会保留
            string udf = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), DataDirName(), "WebView2");
            CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, udf);
            await webView.EnsureCoreWebView2Async(env);
            webReady = true;

            LoadLogin();
            await PrepareWindmillAsync();
            if (pendingPrompt != null) { string p = pendingPrompt; pendingPrompt = null; NavigateAndInject(p); }
        }
        catch (Exception ex)
        {
            AppendStatus("[错误] 内嵌浏览器初始化失败（需要 Edge WebView2 运行时）：" + ex.Message);
        }
    }


    // 把子进程输出转成给业务同事看的状态行：自检只留结论与问题；已知术语替换；按语义着色
    private void AppendStatus(string line)
    {
        if (InvokeRequired)
        {
            try { BeginInvoke((Action)(delegate { AppendStatus(line); })); } catch { }
            return;
        }
        if (line == null) return;
        string t = line.Trim();
        if (t.Length == 0) return;

        if (workerKind == "check")
        {
            if (t.Contains("✗") || t.Contains("失败") || t.Contains("异常") || t.Contains("错误"))
            {
                checkSawProblem = true;
                AppendLine("✗ " + t, ClrErr);
                return;
            }
            if (t.Contains("⚠")) { checkSawProblem = true; AppendLine("⚠ " + t, ClrWarn); return; }
            if (t.StartsWith("自检完成")) { checkSawSummary = true; AppendLine("✓ " + t, ClrOk); return; }
            return; // 版本号、路径等技术细节不展示
        }

        string shown = t.Replace(" Playwright Inspector 窗口", "录制控制小窗口");
        if (shown.StartsWith("未配置端点，仅本地保存")) return; // 旧版直传端点提示，对使用者无意义
        if (shown.StartsWith("位置：")) return;                       // 页脚已显示保存位置，状态区不重复

        Color c = ClrText;
        if (shown.StartsWith("✗") || shown.StartsWith("[错误]") || shown.Contains("失败") || shown.Contains("未能")
            || shown.Contains("无法") || shown.Contains("异常") || shown.Contains("找不到") || shown.StartsWith("[配置] 保存失败"))
        {
            c = ClrErr;
        }
        else if (shown.StartsWith("⚠"))
        {
            c = ClrWarn;
        }
        else if (shown.StartsWith("✓") || shown.StartsWith("已保存") || shown.StartsWith("[配置] 已保存") || shown.StartsWith("已写入")
            || shown.Contains("一切就绪") || shown.StartsWith("上传完成") || shown.StartsWith("脚本已完善") || shown.StartsWith("token 已安全存储"))
        {
            c = ClrOk;
        }
        else if (shown.StartsWith("位置：") || shown.StartsWith("处理的脚本") || shown.StartsWith("录制完成：") || shown.StartsWith("正在"))
        {
            c = ClrMuted;
        }
        AppendLine(shown, c);
    }

    private void AppendLine(string text, Color color)
    {
        if (status == null || status.IsDisposed) return;
        try
        {
            status.SelectionStart = status.TextLength;
            status.SelectionLength = 0;
            status.SelectionColor = color;
            status.AppendText(text + Environment.NewLine);
            status.SelectionColor = status.ForeColor;
            status.SelectionStart = status.TextLength;
            status.ScrollToCaret();
        }
        catch { }
    }

    // ---------- 图标 ----------

    private static Icon MakeIcon()
    {
        using (Bitmap b = new Bitmap(32, 32, PixelFormat.Format32bppArgb))
        {
            using (Graphics g = Graphics.FromImage(b))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (GraphicsPath path = RoundRect(2, 2, 28, 28, 7))
                using (SolidBrush bg = new SolidBrush(ClrAccent))
                {
                    g.FillPath(bg, path);
                }
                using (SolidBrush fg = new SolidBrush(Color.White))
                {
                    g.FillEllipse(fg, 9, 9, 14, 14);
                }
            }
            return Icon.FromHandle(b.GetHicon());
        }
    }

    private static GraphicsPath RoundRect(int x, int y, int w, int h, int r)
    {
        GraphicsPath path = new GraphicsPath();
        int d = r * 2;
        path.AddArc(x, y, d, d, 180, 90);
        path.AddArc(x + w - d, y, d, d, 270, 90);
        path.AddArc(x + w - d, y + h - d, d, d, 0, 90);
        path.AddArc(x, y + h - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        Process w = worker;
        if (w != null && !w.HasExited)
        {
            DialogResult r = MessageBox.Show(
                "任务仍在进行中（录制 / 整理脚本 / 上传）。\n退出后不会关闭已打开的浏览器窗口；进行中的任务会在后台继续，但不再显示进度。\n\n确定要退出吗？",
                Brand("appName", "数字员工蒸馏器"),
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question);
            if (r != DialogResult.Yes) { e.Cancel = true; return; }
        }
        base.OnFormClosing(e);
    }

    [STAThread]
    public static void Main()
    {
        // 本程序用系统自带的 .NET Framework 编译器生成，目标框架为 4.0，默认只启用 SSL3 / TLS 1.0；
        // 流程平台走 HTTPS 时（如 https:// 域名 + 云负载均衡）要求 TLS 1.2，不显式开启会报"未能创建 SSL/TLS 安全通道"。
        try { ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12; } catch { }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new GuiShell());
    }
}

// 步骤条：① 录制 → ② 上传，圆点按状态着色（灰 / 蓝 / 绿 / 红）；整理脚本属于录制后的自动动作，不单独成步
// ---------- 现代样式控件：圆角 / 无边框 / 分段页签 ----------
public static class RoundRect
{
    public static GraphicsPath Create(Rectangle r, int radius)
    {
        GraphicsPath path = new GraphicsPath();
        if (r.Width <= 0 || r.Height <= 0) return path;
        int d = Math.Min(radius * 2, Math.Min(r.Width, r.Height));
        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }
}

// 圆角卡片：圆角裁切 + 1px 描边
public class CardPanel : Panel
{
    public int Radius = 12;
    public Color BorderColor = Color.FromArgb(0xE5, 0xE7, 0xEB);
    public CardPanel()
    {
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        BackColor = Color.White;
    }
    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        if (Width > 0 && Height > 0)
        {
            using (GraphicsPath path = RoundRect.Create(new Rectangle(0, 0, Width, Height), Radius))
                Region = new Region(path);
        }
        Invalidate();
    }
    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using (GraphicsPath path = RoundRect.Create(new Rectangle(0, 0, Width - 1, Height - 1), Radius))
        using (Pen pen = new Pen(BorderColor))
            e.Graphics.DrawPath(pen, path);
    }
}

// 圆角按钮：主按钮实色 / 次按钮白底描边；悬停、按下、禁用态
public class PillButton : Control
{
    private readonly bool primary;
    private bool hover;
    private bool down;
    public PillButton(string text, bool primary)
    {
        this.primary = primary;
        Text = text;
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        BackColor = Color.FromArgb(0xF3, 0xF4, 0xF6); // 与页面底色一致：圆角外露出的就是底色，不需要透明
        Cursor = Cursors.Hand;
        Font = new Font("Microsoft YaHei UI", primary ? 10.5F : 9.5F, primary ? FontStyle.Bold : FontStyle.Regular);
    }
    protected override void OnMouseEnter(EventArgs e) { base.OnMouseEnter(e); hover = true; Invalidate(); }
    protected override void OnMouseLeave(EventArgs e) { base.OnMouseLeave(e); hover = false; down = false; Invalidate(); }
    protected override void OnMouseDown(MouseEventArgs e) { base.OnMouseDown(e); down = true; Invalidate(); }
    protected override void OnMouseUp(MouseEventArgs e) { base.OnMouseUp(e); down = false; Invalidate(); }
    protected override void OnEnabledChanged(EventArgs e) { base.OnEnabledChanged(e); Invalidate(); }
    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        Rectangle r = new Rectangle(0, 0, Width - 1, Height - 1);
        Color bg;
        Color fg;
        if (!Enabled) { bg = Color.FromArgb(0xEC, 0xEE, 0xF1); fg = Color.FromArgb(0xA8, 0xAE, 0xB8); }
        else if (primary) { bg = down ? Color.FromArgb(0x24, 0x5F, 0xC4) : hover ? Color.FromArgb(0x27, 0x63, 0xCD) : Color.FromArgb(0x2F, 0x6F, 0xDB); fg = Color.White; }
        else { bg = down ? Color.FromArgb(0xF3, 0xF4, 0xF6) : hover ? Color.FromArgb(0xF8, 0xF9, 0xFA) : Color.White; fg = Color.FromArgb(0x1F, 0x29, 0x37); }
        using (GraphicsPath path = RoundRect.Create(r, 10))
        {
            using (SolidBrush b = new SolidBrush(bg)) e.Graphics.FillPath(b, path);
            if (!primary && Enabled) using (Pen pen = new Pen(Color.FromArgb(0xE1, 0xE4, 0xE8))) e.Graphics.DrawPath(pen, path);
        }
        TextRenderer.DrawText(e.Graphics, Text, Font, r, fg, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
    }
}

// 分段页签：浅灰圆角底，选中段白底描边
public class SegmentedTabs : Control
{
    private readonly string[] items;
    private int selected = 0;
    public event EventHandler SelectedChanged;
    public SegmentedTabs(string[] items)
    {
        this.items = items;
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        BackColor = Color.FromArgb(0xF3, 0xF4, 0xF6);
        int w = 8;
        foreach (string s in items) w += TextRenderer.MeasureText(s, new Font("Microsoft YaHei UI", 9.5F, FontStyle.Bold)).Width + 44;
        Size = new Size(w, 34);
        Cursor = Cursors.Hand;
    }
    public int SelectedIndex
    {
        get { return selected; }
        set { if (value < 0 || value >= items.Length || value == selected) return; selected = value; Invalidate(); if (SelectedChanged != null) SelectedChanged(this, EventArgs.Empty); }
    }
    private int SegmentWidth(int i) { return TextRenderer.MeasureText(items[i], new Font("Microsoft YaHei UI", 9.5F, FontStyle.Bold)).Width + 44; }
    private Rectangle SegmentRect(int i)
    {
        int x = 4;
        for (int k = 0; k < i; k++) x += SegmentWidth(k);
        return new Rectangle(x, 4, SegmentWidth(i), Height - 8);
    }
    private int Hit(Point p) { for (int i = 0; i < items.Length; i++) if (SegmentRect(i).Contains(p)) return i; return -1; }
    protected override void OnMouseDown(MouseEventArgs e) { base.OnMouseDown(e); int i = Hit(e.Location); if (i >= 0) SelectedIndex = i; } // 按下即切换
    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using (GraphicsPath bgPath = RoundRect.Create(new Rectangle(0, 0, Width - 1, Height - 1), 9))
        using (SolidBrush bg = new SolidBrush(Color.FromArgb(0xE9, 0xEB, 0xEF))) e.Graphics.FillPath(bg, bgPath);
        for (int i = 0; i < items.Length; i++)
        {
            Rectangle r = SegmentRect(i);
            bool sel = i == selected;
            if (sel)
            {
                using (GraphicsPath path = RoundRect.Create(r, 7))
                {
                    using (SolidBrush b = new SolidBrush(Color.White)) e.Graphics.FillPath(b, path);
                    using (Pen pen = new Pen(Color.FromArgb(0xE1, 0xE4, 0xE8))) e.Graphics.DrawPath(pen, path);
                }
            }
            using (Font f = new Font("Microsoft YaHei UI", 9.5F, sel ? FontStyle.Bold : FontStyle.Regular))
                TextRenderer.DrawText(e.Graphics, items[i], f, r, sel ? Color.FromArgb(0x1F, 0x29, 0x37) : Color.FromArgb(0x6B, 0x72, 0x80), TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
        }
    }
}

public class StepStrip : Panel
{
    public const int Idle = 0;
    public const int Active = 1;
    public const int Done = 2;
    public const int Failed = 3;

    private static readonly string[] Names = { "录制", "上传" };
    private int[] states = new int[] { Idle, Idle };

    public StepStrip()
    {
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        BackColor = Color.FromArgb(0xF3, 0xF4, 0xF6); // 与操作区底色一致
    }

    public void Set(int i, int state)
    {
        if (i < 0 || i >= states.Length) return;
        states[i] = state;
        Invalidate();
    }

    public void Reset()
    {
        states = new int[] { Idle, Idle };
        Invalidate();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        int y = Height / 2;
        int startX = 40;
        int gap = 180;
        using (Font numFont = new Font("Microsoft YaHei UI", 9F, FontStyle.Bold))
        using (Font labelFont = new Font("Microsoft YaHei UI", 10F, FontStyle.Bold))
        {
            for (int i = 0; i < Names.Length; i++)
            {
                int cx = startX + i * gap;
                if (i < Names.Length - 1)
                {
                    using (Pen pen = new Pen(states[i] == Done ? Color.FromArgb(34, 139, 72) : Color.FromArgb(229, 231, 235), 2))
                    {
                        g.DrawLine(pen, cx + 22, y, cx + gap - 22, y);
                    }
                }
                Color fill = states[i] == Active ? Color.FromArgb(47, 111, 219)
                           : states[i] == Done ? Color.FromArgb(34, 139, 72)
                           : states[i] == Failed ? Color.FromArgb(206, 52, 52)
                           : Color.FromArgb(229, 231, 235);
                using (SolidBrush b = new SolidBrush(fill))
                {
                    g.FillEllipse(b, cx - 14, y - 14, 28, 28);
                }
                string mark = states[i] == Done ? "√" : states[i] == Failed ? "×" : (i + 1).ToString();
                SizeF ms = g.MeasureString(mark, numFont);
                using (SolidBrush tb = new SolidBrush(Color.White))
                {
                    g.DrawString(mark, numFont, tb, cx - ms.Width / 2f, y - ms.Height / 2f);
                }
                SizeF ls = g.MeasureString(Names[i], labelFont);
                using (SolidBrush lb = new SolidBrush(states[i] == Idle ? Color.FromArgb(107, 114, 128) : Color.FromArgb(31, 41, 55)))
                {
                    g.DrawString(Names[i], labelFont, lb, cx + 24, y - ls.Height / 2f);
                }
            }
        }
    }
}
// Windmill 设置对话框：实例地址 / 工作区 / Token（掩码）/ 自动部署
public class ConfigDialog : Form
{
    public readonly TextBox txtBase;
    public readonly TextBox txtWorkspace;
    public readonly TextBox txtUsername;
    public readonly TextBox txtToken;
    public readonly TextBox txtEmail;
    public readonly TextBox txtPassword;
    public readonly CheckBox chkAutoDeploy;

    public ConfigDialog(string baseUrl, string workspace, string email, bool hasPassword, bool autoDeploy)
    {
        Text = "流程平台设置";
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        MinimizeBox = false;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.CenterParent;
        AutoScaleMode = AutoScaleMode.None;
        BackColor = Color.White;
        ClientSize = new System.Drawing.Size(470, 300);
        Font = new System.Drawing.Font("Microsoft YaHei UI", 9.5F);

        AddLabel("平台地址", 16, 19, 76);
        AddLabel("账号", 16, 69, 76);
        AddLabel("密码", 16, 119, 76);

        txtBase = AddText(100, 15, 350, baseUrl);
        AddHint(100, 40, 350, "平台根地址，不含路径，例如 http://localhost:8095");
        txtEmail = AddText(100, 65, 350, email);
        txtPassword = AddText(100, 115, 350, "");
        txtPassword.UseSystemPasswordChar = true;
        AddHint(100, 140, 350, hasPassword ? "已保存密码，留空表示不改动" : "流程平台登录密码（本机加密保存）");
        // 旧字段保留但不显示（工作区在登录后选择；不需要用户名 / Token）
        txtWorkspace = AddText(-200, -200, 10, workspace);
        txtWorkspace.Visible = false;
        txtUsername = AddText(-200, -200, 10, "");
        txtUsername.Visible = false;
        txtToken = AddText(-200, -200, 10, "");
        txtToken.Visible = false;

        chkAutoDeploy = new CheckBox();
        chkAutoDeploy.Text = "上传后自动部署（默认只存草稿）";
        chkAutoDeploy.Location = new System.Drawing.Point(100, 172);
        chkAutoDeploy.Size = new System.Drawing.Size(350, 24);
        chkAutoDeploy.Checked = autoDeploy;
        Controls.Add(chkAutoDeploy);

        AddHint(16, 206, 438, "工作区在登录后选择（当前：" + (workspace.Length > 0 ? workspace : "未选择") + "）。客户端启动时自动登录流程平台，不需要 Token。", 36);

        Button ok = new Button();
        ok.Text = "保存";
        ok.Location = new System.Drawing.Point(270, 260);
        ok.Size = new System.Drawing.Size(84, 28);
        ok.DialogResult = DialogResult.OK;
        Controls.Add(ok);
        Button cancel = new Button();
        cancel.Text = "取消";
        cancel.Location = new System.Drawing.Point(366, 260);
        cancel.Size = new System.Drawing.Size(84, 28);
        cancel.DialogResult = DialogResult.Cancel;
        Controls.Add(cancel);
        AcceptButton = ok;
        CancelButton = cancel;
    }

    private void AddLabel(string text, int x, int y, int w)
    {
        Label l = new Label();
        l.Text = text;
        l.Location = new System.Drawing.Point(x, y);
        l.Size = new System.Drawing.Size(w, 18);
        l.TextAlign = System.Drawing.ContentAlignment.MiddleRight;
        Controls.Add(l);
    }

    private TextBox AddText(int x, int y, int w, string value)
    {
        TextBox t = new TextBox();
        t.Location = new System.Drawing.Point(x, y);
        t.Size = new System.Drawing.Size(w, 23);
        t.Text = value == null ? "" : value;
        Controls.Add(t);
        return t;
    }

    private void AddHint(int x, int y, int w, string text, int h = 18)
    {
        Label l = new Label();
        l.Text = text;
        l.Location = new System.Drawing.Point(x, y);
        l.Size = new System.Drawing.Size(w, h);
        l.ForeColor = System.Drawing.Color.DimGray;
        l.Font = new System.Drawing.Font("Microsoft YaHei UI", 8.25F);
        Controls.Add(l);
    }
}
