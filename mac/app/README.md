# Mac 版封装说明（Apple Silicon）

> 更新于 2026-12-07。本目录取代了 `mac/` 下早期的「终端窗口方案」。
> 状态（2026-12-07）：Node 侧已在 Windows 上对着真实 Windmill 端到端验证；`.app` 已通过 GitHub Actions 云编译产出，并做了结构检查；**尚未在 Mac 真机上运行过**，见文末「待真机确认」。

## 一、结构

Mac 版不是另写一套，而是把 Windows 版里“壳”和“业务”分开之后，只重做了壳：

| 层 | 内容 | 位置 | 状态 |
| --- | --- | --- | --- |
| 业务编排 | 录制、整理脚本、上传、生成提示词、自检 | `gui/server.js`（Node） | 两端共用，Windows 上已验证 |
| 界面 | 录制页签（分段页签、按钮、步骤条、运行状态、页脚） | `gui/index.html` 等（网页） | 两端共用，Windows 上已验证 |
| 平台入口 | 录制 / 停止 / 自检 | `mac/recorder-mac.js` | 已写，待真机 |
| 原生壳 | 窗口、页签、内嵌浏览器、填入提示词 | `mac/app/Sources/main.swift` | 已写，待编译 |

壳与 Node 的分工：壳只认四件事，其余全部问 Node。

```
壳（Swift）                                 本地服务 gui/server.js --stdio
  窗口 + 「录制 | 流程固化」页签      ──▶     界面网页、流程平台代理、业务编排
  录制页签   = 本地网页               ◀──     ready  { url }
  流程固化   = 流程平台（顶层加载）    ◀──     windmill { url, inject, prompt }
  外链转系统浏览器                     ──▶     injected { ok }
```

为什么流程平台页必须“顶层加载”：Windmill 发现自己被嵌在别的网页里（iframe）时会主动隐藏 AI 构建器，这是它前端里的明确判断。所以壳里放了两个内嵌浏览器页，流程平台占满整个页签。

## 二、怎么出包

### 方式 A：云编译（推荐）

`.github/workflows/build-mac.yml`，在 GitHub 的 Mac 机器上编译打包：

1. 代码推到 GitHub 仓库。
2. 仓库页 → Actions → `build-mac` → `Run workflow`（或打一个 `mac-v*` 的 tag）。
3. 跑完后在该次运行页的 Artifacts 里下载 `macos-build-arm64`（下载到的是 `macos-build-arm64.zip`）。
   这里是两层压缩：GitHub 自动打的这个 zip 里，装的才是应用包 `task-recorder-macos-arm64.zip`，要再解压一次才得到应用。

仓库：`https://github.com/mrqiqiqiqi/playwright-recorder-mvp`（公开）。首次构建已于 2026-12-07 通过。

把 zip 原样传到 Mac 上再解压，不要先解压成文件夹再传，否则可执行权限会丢。
压缩包由 macOS 自带工具打包，文件名编码没有打通用标记：请在 Mac 上解压，不要经 Windows 解压再转手，否则会出现乱码目录名。

仓库公开时 Actions 分钟数免费；若改为私有，Mac 机器按 10 倍扣分钟，免费额度每月大约够 20 到 40 次。

云编译拿不到 `branding.json`（不入库），所以产出的是中性缺省命名的包，用来验证「能编译、能出包」。正式发包要在带有 `branding.json` 的环境里运行 `build.sh`（见方式 B）。

### 方式 B：任意一台 Mac

```bash
xcode-select --install          # 只装命令行工具，一次即可
cd <仓库根目录>
npm ci
curl -fsSLo node.tar.gz https://nodejs.org/dist/v24.14.1/node-v24.14.1-darwin-arm64.tar.gz
mkdir -p out && tar xzf node.tar.gz -C out
bash mac/app/build.sh --node-dir out/node-v24.14.1-darwin-arm64
```

产物在 `mac/dist/task-recorder-macos-arm64.zip`，里面的 `.app` 名称取自 `branding.json` 的 `appName`。包体约 140MB，主要是内置的 Node（约 114MB）和 playwright（约 18MB）。

### 没有 .app 时的过渡方式

双击 `mac/启动录制.command`：起同一个本地服务，界面开在默认浏览器里，「流程固化」是一个自动弹出的窗口。功能完整，只是没有独立应用窗口。

## 三、首次打开

未签名的包会被系统拦一次：

- macOS 14 及以前：右键点应用 → 「打开」→ 再点一次「打开」。
- macOS 15 及以后：先双击被拦一次，然后到「系统设置 → 隐私与安全性」里点「仍要打开」。

IT 批量处理：`xattr -dr com.apple.quarantine <解压出来的 .app>`，清掉隔离标记后不再拦。

## 四、签名与公证（正式推广前）

需要 Apple 开发者账号（¥688/年）。配好仓库 Secrets 后，云编译会自动签名并公证，用户双击即开：

| Secret | 内容 |
| --- | --- |
| `MACOS_CERTIFICATE` | 开发者证书 `.p12` 的 base64 |
| `MACOS_CERTIFICATE_PASSWORD` | `.p12` 的密码 |
| `CODESIGN_IDENTITY` | 例如 `Developer ID Application: 公司名 (TEAMID)` |
| `NOTARY_PROFILE` | 公证凭据的名字（自定） |
| `NOTARY_KEYCHAIN_PROFILE_JSON` | 公证凭据 JSON 的 base64（Apple ID、Team ID、专用密码） |

这部分流程尚未实际跑过，拿到账号后需要验证一轮。

## 五、安全说明

- 本地服务只监听 `127.0.0.1`，每次启动生成随机会话密钥，界面与接口都要求携带（HttpOnly + SameSite=Strict），其它网页借不到本机的登录态。
- 流程平台的登录 Cookie 由本地服务持有并注入上游请求，不进代码仓库，也不下发给网页。
- 登录凭据：Windows 用 DPAPI 文件，macOS 存钥匙串（服务名为 `branding.json` 里 `bundleId` 加 `.windmill-login`）。

## 六、待真机确认

以下各项在 Windows 开发机上无法验证，首次在 Mac 上运行时请逐项确认：

| # | 事项 | 怎么验 |
| --- | --- | --- |
| 1 | Swift 壳编译 | 已完成：2026-12-07 云编译通过，产物结构与权限检查通过 |
| 2 | 壳能否拉起内置 Node 并显示界面 | 双击应用，应看到录制界面和自检结论 |
| 3 | 登录恢复（钥匙串）、设置对话框登录 | 首次填账号密码，重启后应自动登录 |
| 4 | 录制：Edge 或 Chrome 窗口弹出，操作后关闭窗口即结束 | 完整录一次 |
| 5 | 「停止并保存」：给 codegen 发结束信号后自动落盘 | 录制中点停止 |
| 6 | 整理脚本：用系统浏览器无头重放 | 录制后看是否生成 DOM 快照 |
| 7 | 首次写入「文稿」文件夹的系统授权弹窗 | 首次录制会弹一次，点允许 |
| 8 | 上传后流程平台页签是否为登录态、提示词是否填进对话框 | 录一次并走完上传 |
| 9 | 退出时是否收尾子进程（录制浏览器不残留） | 录制中退出应用 |
| 10 | 未签名包的首次打开流程 | 按第三节操作 |
| 11 | 签名与公证 | 有账号后验证 |
