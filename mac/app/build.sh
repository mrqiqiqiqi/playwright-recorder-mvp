#!/bin/bash
# 数字员工任务录制器 · macOS 打包脚本（Apple Silicon）
#
# 在 macOS 上运行（本机或云编译的 Mac 机器）。只依赖 Xcode 命令行工具，不需要完整 Xcode：
#   xcode-select --install        （装一次）
#   mac/app/build.sh --node-dir <darwin-arm64 版 Node 解压目录>
#
# 产物：mac/dist/task-recorder-macos-arm64.zip（内含 .app）
#
# 产品名、企业名称、支持信息、应用标识取自仓库根目录的 branding.json（不入库，按部署环境提供）；
# 没有该文件时用 branding.example.json 对应的中性缺省值。
#
# 签名与公证（可选，正式推广前做；需要 Apple 开发者账号）：
#   export CODESIGN_IDENTITY="Developer ID Application: <公司名> (<TeamID>)"
#   mac/app/build.sh --node-dir ...            → 用开发者证书签名（加固运行时）
#   export NOTARY_PROFILE="<profile 名>"      → 再做公证并装订票据
#   （profile 用 `xcrun notarytool store-credentials <名字>` 在本机钥匙串里创建一次）
#   不设置这些变量时只做本地签名：能运行，但用户首次打开会被 Gatekeeper 拦一次。

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
EXECUTABLE="TaskRecorder"
OUT_DIR="$ROOT/mac/dist"
NODE_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --node-dir) NODE_DIR="$2"; shift 2 ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    *) echo "未知参数：$1"; exit 2 ;;
  esac
done

if [[ -z "$NODE_DIR" || ! -f "$NODE_DIR/bin/node" ]]; then
  echo "【错误】请用 --node-dir 指定 darwin-arm64 版 Node 的解压目录（其中应有 bin/node）。"
  exit 2
fi
if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "【错误】打包必须在 macOS 上进行（编译 Swift 壳需要 Apple 的工具链）。"
  exit 2
fi
if [[ "$(uname -m)" != "arm64" ]]; then
  echo "【提示】当前机器不是 Apple Silicon：仍可交叉编译 arm64，但无法在本机试运行。"
fi
if ! SDK="$(xcrun --sdk macosx --show-sdk-path 2>/dev/null)"; then
  echo "【错误】找不到 macOS SDK。请先执行：xcode-select --install"
  exit 1
fi
# 取配置用的 Node：优先包内的；在非 arm64 机器上无法运行时退回系统 Node
NODE_BIN="$NODE_DIR/bin/node"
if ! "$NODE_BIN" -v >/dev/null 2>&1; then
  NODE_BIN="$(command -v node || true)"
fi
if [[ -z "$NODE_BIN" ]]; then
  echo "【错误】需要一个可运行的 Node 来读取 branding 配置。"
  exit 1
fi
APP_NAME="$("$NODE_BIN" "$ROOT/branding.js" appName "$ROOT")"
if [[ -z "$APP_NAME" ]]; then APP_NAME="数字员工任务录制器"; fi

if [[ ! -d "$ROOT/node_modules/playwright-core" ]]; then
  echo "【错误】依赖未安装：请先在仓库根目录执行 npm ci"
  exit 1
fi

BUILD="$HERE/.build"
rm -rf "$BUILD"
mkdir -p "$BUILD"
APP="$BUILD/$APP_NAME.app"
RES="$APP/Contents/Resources"

# 1) 编译原生壳
echo "[1/4] 编译 Swift 壳"
swiftc -O -target arm64-apple-macos12.0 -sdk "$SDK" \
  -framework AppKit -framework WebKit \
  "$HERE/Sources/main.swift" -o "$BUILD/$EXECUTABLE"

# 2) 组装 .app
echo "[2/4] 组装 .app"
mkdir -p "$APP/Contents/MacOS" "$RES/app/mac" "$RES/node/bin"
cp "$BUILD/$EXECUTABLE" "$APP/Contents/MacOS/$EXECUTABLE"
"$NODE_BIN" "$HERE/render-info-plist.js" "$HERE/Info.plist.template" "$ROOT" "$APP/Contents/Info.plist" "$EXECUTABLE"
cp "$HERE/app.icns" "$RES/app.icns"

# 界面与业务脚本（两端共用同一份；recorder.js 是 Windows 专用入口，Mac 用 mac/recorder-mac.js）
for f in gui branding.js branding.example.json enrich-gui.js enrich.js upload.js config.json package.json package-lock.json; do
  cp -R "$ROOT/$f" "$RES/app/$f"
done
if [[ -f "$ROOT/branding.json" ]]; then cp "$ROOT/branding.json" "$RES/app/branding.json"; fi
cp "$ROOT/mac/recorder-mac.js" "$ROOT/mac/recorder.platform.js" "$RES/app/mac/"
cp -R "$ROOT/node_modules" "$RES/app/node_modules"
find "$RES/app" -name '.DS_Store' -delete

# 包内 Node：只需要解释器本身（npm 仅在「补装依赖」时用，正式包已自带依赖）
cp "$NODE_DIR/bin/node" "$RES/node/bin/node"
chmod +x "$RES/node/bin/node" "$APP/Contents/MacOS/$EXECUTABLE"

# 3) 签名
echo "[3/4] 签名"
if [[ -n "${CODESIGN_IDENTITY:-}" ]]; then
  # 公证要求包内每个可执行文件都用开发者证书签名并开启加固运行时：内置 Node 要单独签
  codesign --force --options runtime --entitlements "$HERE/Entitlements.plist" \
    --sign "$CODESIGN_IDENTITY" "$RES/node/bin/node"
  codesign --force --deep --options runtime --entitlements "$HERE/Entitlements.plist" \
    --sign "$CODESIGN_IDENTITY" "$APP"
else
  echo "      未设置 CODESIGN_IDENTITY：仅做本地签名（用户首次打开需在系统设置里放行）"
  codesign --force --sign - "$RES/node/bin/node"
  codesign --force --deep --sign - "$APP"
fi

# 4) 打包
echo "[4/4] 压缩"
mkdir -p "$OUT_DIR"
ZIP="$OUT_DIR/task-recorder-macos-arm64.zip"
rm -f "$ZIP"
ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP"

if [[ -n "${CODESIGN_IDENTITY:-}" && -n "${NOTARY_PROFILE:-}" ]]; then
  echo "      公证中（通常 2~10 分钟）…"
  xcrun notarytool submit "$ZIP" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$APP"
  rm -f "$ZIP"
  ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP"
  echo "      已公证并装订票据"
fi

echo
echo "完成：$ZIP"
du -sh "$APP" "$ZIP" | sed 's/^/   /'
