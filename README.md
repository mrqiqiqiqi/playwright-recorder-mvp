# 数字员工任务录制器

业务同事在浏览器里把操作做一遍，工具自动录制、整理出页面结构、上传到流程平台（Windmill），并把需求填进 AI 对话框，由 AI 固化成自动化任务。

## 使用流程

1. 点「开始录制」，在弹出的浏览器里把业务操作做一遍，关闭浏览器。
2. 客户端自动整理脚本（重放一遍操作，采集每一步的页面快照），自动上传到流程平台，自动切到「流程固化」页签。
3. 流程平台的 AI 对话框里已经填好提示词（录制脚本、页面快照和录制概况都在里面）。
4. 在“业务说明：”后补一句，点发送，AI 开始构建。

## 支持平台

| 平台 | 形态 | 状态 |
| --- | --- | --- |
| Windows 10 / 11 | 原生窗口（WinForms + WebView2），双击 exe 即用 | 已在日常使用 |
| Windows，以及任何装了 Node 的系统 | 浏览器模式：`node gui/server.js` | 已验证 |
| macOS（Apple Silicon） | 原生 `.app`（Swift + WKWebView），云编译产出 | 已能出包，尚未真机验证 |
| macOS，过渡方式 | 双击 `mac/启动录制.command`，界面开在浏览器里 | 尚未真机验证 |

## 一次录制会产生什么

默认保存在 `Documents\PlaywrightScripts`（可用 `config.json` 的 `SCRIPT_DIR` 修改）：

| 文件 | 内容 |
| --- | --- |
| `rec-<时间>.js` | Playwright 原始录制，只表示操作意图和顺序，不直接部署 |
| `rec-<时间>.dom.json` | 页面快照：每一步的定位表达式、目标元素、所在容器和页面级结构 |
| `manifest.json` | 脚本与快照的关联信息和统计 |

上传后在流程平台里对应两个对象：脚本草稿 `u/<用户名>/recordings/rec-<时间>`，以及页面快照 Resource `…_dom`。

## 目录结构

| 路径 | 作用 |
| --- | --- |
| `GuiShell.cs` | Windows 窗口壳，由 `build-gui.bat` 编译成 exe |
| `gui/` | 两端共用的界面（网页）和本地服务 `server.js`（自检、录制、整理、上传、提示词、流程平台代理） |
| `recorder.js` | Windows 录制入口。零改动，有 SHA256 基线测试守护 |
| `mac/recorder-mac.js` | macOS 录制入口，与 `recorder.js` 走同一套 `--gui` 输出协议 |
| `enrich-gui.js` | 命令行编排器：录制 → 整理 → 上传 |
| `enrich.js` | 整理脚本：重放录制并采集每一步的页面快照 |
| `upload.js` | 命令行上传（Token 方式） |
| `branding.js`、`branding.example.json` | 品牌与联系信息的读取逻辑和配置样例 |
| `mac/app/` | Mac 原生壳（Swift）、打包脚本、应用图标 |
| `.github/workflows/build-mac.yml` | macOS 云编译 |
| `test/`、`mac/test/` | 自动化测试 |

## 开发与验证

需要 Node 20 或更高版本。Windows 上可以直接用仓库自带的便携运行时 `runtime\node.exe`，不依赖系统环境。完整测试套件在 Windows 上运行，需要系统里有 Edge。

```bash
npm ci                                   # 安装依赖（playwright）
```

Windows：

```bat
runtime\node.exe --test --test-concurrency=1 "test/*.test.js" "mac/test/*.test.js"
build-gui.bat
```

macOS：完整套件里有 Windows 壳的用例，目前只单独跑平台层测试。

```bash
node mac/test/platform.test.js
bash mac/app/build.sh --node-dir <darwin-arm64 版 Node 解压目录>
```

不要直接运行不带参数的 `node --test`，它会连依赖包内部的测试一起跑。

Mac 的云编译和打包细节见 [mac/app/README.md](mac/app/README.md)。

## 品牌与联系信息

企业名称、产品名、支持信息、应用标识、本机数据目录名都不写在代码里，统一放在程序目录的 `branding.json`：

| 字段 | 用途 |
| --- | --- |
| `appName` | 产品显示名：窗口标题、菜单、上传描述 |
| `companyName` | 企业名称，用于需要单独署名的位置，如应用版权 |
| `supportText` | 界面底部的技术支持信息 |
| `bundleId` | 应用标识（反向域名），也用作钥匙串服务名前缀 |
| `dataDirName` | 本机数据目录名，存放登录凭据和内嵌浏览器缓存 |

`branding.json` 按部署环境提供，不入库。字段说明和样例见 [branding.example.json](branding.example.json)；缺少该文件时程序用中性缺省值运行。

## 配置与凭据

- `config.json`：录制脚本的保存目录等。
- `windmill.config.json`：命令行上传用的实例地址、工作区和 Token 配置，不入库。
- 流程平台的登录账号：客户端「设置」里填写，本机加密保存（Windows 用 DPAPI，macOS 用钥匙串），不进仓库。
- 浏览器模式下的本地服务只监听 `127.0.0.1`，每次启动生成随机会话密钥，其它网页无法借用本机的登录态。

## 已知限制

- Mac 版已完成出包，但还没有在真机上跑过。验证清单见 [mac/app/README.md](mac/app/README.md)。
- 录制脚本里可能包含明文输入，例如登录时键入的账号密码。它会原样进入脚本草稿和给 AI 的提示词。
- 流程平台页面必须顶层加载：Windmill 发现自己被嵌在其它网页里时会隐藏 AI 构建器，所以客户端用的是整页内嵌浏览器，而不是网页内嵌。

## 更多文档

- [Windows 安装与使用说明](Windows%20安装与使用说明.md)
- [Mac 版封装说明](mac/app/README.md)
