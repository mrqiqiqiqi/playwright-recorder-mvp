#!/bin/bash
# Mac 版启动入口（未安装 .app 时的过渡方式）：启动录制器本地服务，并在默认浏览器打开界面
# 双击本文件 → 按芯片架构选择包内 darwin Node → node gui/server.js
# 双架构支持：arm64 / x64 各自的 darwin Node，按机器自动选择
#
# 首次使用提示（打包侧须处理）：
#   - zip 解压后 .command 可能没有执行权限：chmod +x mac/启动录制.command
#   - Gatekeeper quarantine：xattr -dr com.apple.quarantine <解压目录>
#   [待真机确认] 以上两项在真机上的实际表现
#
# 旧的终端菜单已由图形界面取代；命令行仍可手工排查：node mac/recorder-mac.js --cli <check|record|stop>

set -u
cd "$(dirname "$0")/.."   # 进入包根目录（mac/ 的上一级）

ARCH="$(uname -m)"
if [ "$ARCH" = "arm64" ]; then
  NODE="./mac/runtime/node-darwin-arm64/bin/node"
elif [ "$ARCH" = "x86_64" ]; then
  NODE="./mac/runtime/node-darwin-x64/bin/node"
else
  echo "【错误】无法识别的芯片架构：$ARCH（支持 arm64 / x86_64），请联系管理员。"
  read -r -p "按回车键关闭窗口…"
  exit 1
fi

if [ ! -x "$NODE" ]; then
  echo "【错误】包内 darwin Node 缺失或不可执行：$NODE"
  echo "处理方式："
  echo "  1) 若首次安装后提示「com.apple.quarantine」，请在终端执行：xattr -dr com.apple.quarantine ."
  echo "  2) 若提示无权限，请执行：chmod +x mac/启动录制.command \"$NODE\""
  echo "  3) 仍失败请联系管理员重新分发安装包。"
  read -r -p "按回车键关闭窗口…"
  exit 1
fi

"$NODE" gui/server.js
RC=$?
if [ "$RC" -ne 0 ]; then
  echo "【错误】录制器启动失败（退出码 $RC），请联系管理员。"
  read -r -p "按回车键关闭窗口…"
fi
