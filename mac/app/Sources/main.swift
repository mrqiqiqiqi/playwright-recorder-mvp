// 数字员工任务录制器 · macOS 壳（Apple Silicon）
// 产品名、企业名称等不写死在这里：打包时由 branding 配置写入 Info.plist，运行时从 Info.plist 读取。
//
// 这里只做四件事，业务全部在 gui/server.js（Node），两端共用：
//   1. 窗口与分段页签（录制 / 流程固化）
//   2. 两个内嵌浏览器页：录制界面（本地网页）与流程平台（经本地服务代理的 Windmill，必须顶层加载）
//   3. 外部链接转交系统浏览器
//   4. 流程平台页就绪后，执行 Node 下发的脚本，把提示词填进 AI 对话框
//
// 与 Node 的协议（gui/server.js --stdio）：Node 的 stdout 每行一个 JSON 事件；回执写进 Node 的 stdin。
//   ready    { url }                  录制界面地址（带一次性会话密钥）
//   windmill { url, inject, prompt }  切到流程平台、加载 url、轮询执行 inject 直到返回 "ok"
//   tab      { name, url }            切到流程平台
//   busy     { busy }                 任务状态（退出前确认用）
//   回执：{ "type": "injected", "ok": true }

import AppKit
import WebKit

private let kBusyText = [
    "check": "正在检查运行环境…",
    "record": "录制中…",
    "chain": "正在整理脚本…",
    "upload": "正在上传…",
]

final class Shell: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    // 产品名：打包时由 branding 配置写入 Info.plist（CFBundleName）
    private let appName = (Bundle.main.infoDictionary?["CFBundleName"] as? String) ?? "TaskRecorder"
    private var window: NSWindow!
    private var segment: NSSegmentedControl!
    private var statusLabel: NSTextField!
    private var recordView: WKWebView!
    private var windmillView: WKWebView!

    private var node: Process?
    private var stdinPipe: Pipe?
    private var localPort: Int?
    private var busy = false
    private var quitting = false
    private var lineBuffer = ""
    private var lastError = ""

    private var injectJS: String?
    private var injectTries = 0

    // MARK: - 生命周期

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        buildWindow()
        startNode()
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if busy {
            let alert = NSAlert()
            alert.messageText = "任务仍在进行中（录制 / 整理脚本 / 上传）。"
            alert.informativeText = "退出后不会关闭已打开的浏览器窗口；进行中的任务会中断。\n\n确定要退出吗？"
            alert.alertStyle = .warning
            alert.addButton(withTitle: "退出")
            alert.addButton(withTitle: "取消")
            if alert.runModal() != .alertFirstButtonReturn {
                return .terminateCancel
            }
        }
        return .terminateNow
    }

    func applicationWillTerminate(_ notification: Notification) {
        quitting = true
        // SIGTERM：本地服务收到后会先收尾自己拉起的子进程（录制浏览器等）再退出
        node?.terminate()
    }

    // MARK: - 菜单栏（没有 nib，需要自己搭；没有「编辑」菜单时网页里的复制粘贴快捷键不生效）

    private func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关于 \(appName)", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 \(appName)", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 \(appName)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        let editItem = NSMenuItem()
        let edit = NSMenu(title: "编辑")
        let items: [(String, Selector, String)] = [
            ("撤销", Selector(("undo:")), "z"),
            ("重做", Selector(("redo:")), "Z"),
            ("剪切", #selector(NSText.cut(_:)), "x"),
            ("拷贝", #selector(NSText.copy(_:)), "c"),
            ("粘贴", #selector(NSText.paste(_:)), "v"),
            ("全选", #selector(NSText.selectAll(_:)), "a"),
        ]
        for (title, action, key) in items {
            edit.addItem(NSMenuItem(title: title, action: action, keyEquivalent: key))
        }
        editItem.submenu = edit
        main.addItem(editItem)

        NSApp.mainMenu = main
    }

    // MARK: - 窗口

    private func buildWindow() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1020, height: 720),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = appName
        window.minSize = NSSize(width: 820, height: 600)
        // 与界面页的底色一致（#F3F4F6），页签栏和网页之间没有色差
        window.backgroundColor = NSColor(srgbRed: 0.953, green: 0.957, blue: 0.965, alpha: 1)
        window.center()

        let content = NSView()
        window.contentView = content

        segment = NSSegmentedControl(labels: ["录制", "流程固化"], trackingMode: .selectOne,
                                     target: self, action: #selector(tabChanged(_:)))
        segment.segmentStyle = .rounded
        segment.selectedSegment = 0

        statusLabel = NSTextField(labelWithString: "")
        statusLabel.font = NSFont.systemFont(ofSize: 12.5)
        statusLabel.textColor = .secondaryLabelColor
        statusLabel.alignment = .right
        statusLabel.lineBreakMode = .byTruncatingTail

        recordView = makeWebView()
        windmillView = makeWebView()
        windmillView.isHidden = true

        let views: [NSView] = [segment, statusLabel, recordView, windmillView]
        for view in views {
            view.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(view)
        }

        // 网页占满页签栏以下的整块区域：界面页自带左右留白，这里不再另加
        NSLayoutConstraint.activate([
            segment.topAnchor.constraint(equalTo: content.topAnchor, constant: 13),
            segment.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20),

            statusLabel.centerYAnchor.constraint(equalTo: segment.centerYAnchor),
            statusLabel.leadingAnchor.constraint(greaterThanOrEqualTo: segment.trailingAnchor, constant: 16),
            statusLabel.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -20),

            recordView.topAnchor.constraint(equalTo: content.topAnchor, constant: 56),
            recordView.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            recordView.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            recordView.bottomAnchor.constraint(equalTo: content.bottomAnchor),

            windmillView.topAnchor.constraint(equalTo: recordView.topAnchor),
            windmillView.leadingAnchor.constraint(equalTo: recordView.leadingAnchor),
            windmillView.trailingAnchor.constraint(equalTo: recordView.trailingAnchor),
            windmillView.bottomAnchor.constraint(equalTo: recordView.bottomAnchor),
        ])

        window.makeKeyAndOrderFront(nil)
    }

    private func makeWebView() -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default() // 持久化：流程平台记住的偏好（如所在页面）保留
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = true
        return view
    }

    @objc private func tabChanged(_ sender: NSSegmentedControl) {
        showWindmill(sender.selectedSegment == 1)
    }

    private func showWindmill(_ on: Bool) {
        segment.selectedSegment = on ? 1 : 0
        windmillView.isHidden = !on
        recordView.isHidden = on
    }

    // MARK: - 内置运行环境（Node）

    private func startNode() {
        guard let resources = Bundle.main.resourcePath else {
            fail("找不到程序资源目录，请重新安装。")
            return
        }
        let appDir = resources + "/app"
        let nodePath = resources + "/node/bin/node"
        guard FileManager.default.fileExists(atPath: nodePath),
              FileManager.default.fileExists(atPath: appDir + "/gui/server.js") else {
            fail("程序目录不完整（缺少内置运行环境），请重新安装。")
            return
        }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        process.arguments = [appDir + "/gui/server.js", "--stdio"]
        process.currentDirectoryURL = URL(fileURLWithPath: appDir)

        var env = ProcessInfo.processInfo.environment
        env["RECORDER_BUNDLED_NODE"] = "1" // 告知 Node：这是包内运行时，不做「系统 Node 误用」拦截
        env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin" + (env["PATH"].map { ":" + $0 } ?? "")
        let browsers = resources + "/ms-playwright"
        if FileManager.default.fileExists(atPath: browsers) {
            env["PLAYWRIGHT_BROWSERS_PATH"] = browsers
        }
        process.environment = env

        let output = Pipe()
        let input = Pipe()
        let errors = Pipe()
        process.standardOutput = output
        process.standardInput = input
        process.standardError = errors
        stdinPipe = input

        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard let text = String(data: data, encoding: .utf8) else { return }
            DispatchQueue.main.async { self?.consume(text) }
        }
        errors.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard let text = String(data: data, encoding: .utf8) else { return }
            DispatchQueue.main.async {
                self?.lastError = String((self?.lastError ?? "").appending(text).suffix(1500))
            }
        }
        process.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async { self?.nodeExited(code: proc.terminationStatus) }
        }

        do {
            try process.run()
        } catch {
            fail("内置运行环境启动失败：\(error.localizedDescription)")
            return
        }
        node = process
    }

    // Node 的输出按行取 JSON 事件（一次读取可能只有半行，也可能有多行）
    private func consume(_ text: String) {
        lineBuffer += text
        while let range = lineBuffer.range(of: "\n") {
            let line = String(lineBuffer[lineBuffer.startIndex..<range.lowerBound]).trimmingCharacters(in: .whitespaces)
            lineBuffer.removeSubrange(lineBuffer.startIndex..<range.upperBound)
            guard !line.isEmpty,
                  let data = line.data(using: .utf8),
                  let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
            handle(event)
        }
        if lineBuffer.utf8.count > 8_000_000 {
            lineBuffer = "" // 异常保护：单行不可能这么大
        }
    }

    private func send(_ message: [String: Any]) {
        guard node?.isRunning == true,
              let data = try? JSONSerialization.data(withJSONObject: message),
              let newline = "\n".data(using: .utf8),
              let pipe = stdinPipe else { return }
        pipe.fileHandleForWriting.write(data)
        pipe.fileHandleForWriting.write(newline)
    }

    private func nodeExited(code: Int32) {
        guard !quitting else { return }
        let alert = NSAlert()
        alert.messageText = "录制器的本地服务已退出（代码 \(code)）"
        var text = "请重新打开“\(appName)”。若反复出现，请联系 IT。"
        if !lastError.isEmpty {
            text += "\n\n" + lastError
        }
        alert.informativeText = text
        alert.alertStyle = .critical
        alert.runModal()
        NSApp.terminate(nil)
    }

    private func fail(_ message: String) {
        let alert = NSAlert()
        alert.messageText = message
        alert.alertStyle = .critical
        alert.runModal()
        NSApp.terminate(nil)
    }

    // MARK: - 事件

    private func handle(_ event: [String: Any]) {
        switch event["type"] as? String {
        case "ready":
            if let text = event["url"] as? String, let url = URL(string: text) {
                localPort = url.port
                recordView.load(URLRequest(url: url))
            }

        case "windmill":
            injectJS = event["inject"] as? String
            injectTries = 0
            if let prompt = event["prompt"] as? String {
                // 兜底：提示词同时放进剪贴板，页面没填上也能直接粘贴
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(prompt, forType: .string)
            }
            showWindmill(true)
            if let text = event["url"] as? String, let url = URL(string: text) {
                windmillView.load(URLRequest(url: url))
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                    self?.runInject()
                }
            }

        case "tab":
            if event["name"] as? String == "windmill" {
                showWindmill(true)
                if windmillView.url == nil,
                   let text = event["url"] as? String,
                   let url = URL(string: text) {
                    windmillView.load(URLRequest(url: url))
                }
            }

        case "busy":
            let kind = event["busy"] as? String ?? "idle"
            busy = kind != "idle"
            statusLabel.stringValue = kBusyText[kind] ?? ""

        default:
            break
        }
    }

    // 流程平台页加载后轮询填入（每 0.5 秒一次，最多约 20 秒），脚本由 Node 下发，返回 "ok" 即成功
    private func runInject() {
        guard let script = injectJS else { return }
        injectTries += 1
        windmillView.evaluateJavaScript(script, in: nil, in: .page) { [weak self] result in
            guard let self = self else { return }
            if case .success(let value) = result, value as? String == "ok" {
                self.injectJS = nil
                self.send(["type": "injected", "ok": true])
            } else if self.injectTries >= 40 {
                self.injectJS = nil
                self.send(["type": "injected", "ok": false])
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                    self?.runInject()
                }
            }
        }
    }

    // MARK: - 导航策略

    private func isLocal(_ url: URL?) -> Bool {
        guard let url = url, let host = url.host, let port = localPort else { return false }
        return (host == "127.0.0.1" || host == "localhost") && url.port == port
    }

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if isLocal(url) || url.scheme == "about" {
            decisionHandler(.allow)
            return
        }
        // 应用内只显示自己的界面与流程平台；其它链接交给系统浏览器
        if url.scheme == "http" || url.scheme == "https" {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }
}

// MARK: - 入口

let application = NSApplication.shared
let delegate = Shell()
application.delegate = delegate
application.setActivationPolicy(.regular)
if let iconURL = Bundle.main.url(forResource: "app", withExtension: "icns"),
   let icon = NSImage(contentsOf: iconURL) {
    application.applicationIconImage = icon
}
application.run()
