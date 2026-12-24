#!/usr/bin/env bash
set -euo pipefail

APP_SUPPORT="$HOME/Library/Application Support/bili-app-glass"
PLIST="$HOME/Library/LaunchAgents/com.blg.bilibili.glass.plist"
APP="/Applications/哔哩哔哩.app"
BIN="$APP/Contents/MacOS/哔哩哔哩"
ORIG_BIN="$APP/Contents/MacOS/哔哩哔哩-bin"
UID_NUM="$(id -u)"

if [ -f "$PLIST" ]; then
  launchctl bootout "gui/${UID_NUM}" "$PLIST" >/dev/null 2>&1 || true
  rm -f "$PLIST"
  echo "已卸载 LaunchAgent：$PLIST"
fi

pkill -f "$APP_SUPPORT/watch.py" >/dev/null 2>&1 || true
pkill -f "$APP_SUPPORT/inject.py" >/dev/null 2>&1 || true

if [ -f "$ORIG_BIN" ] && [ -f "$BIN" ] && head -c 2 "$BIN" | grep -q '^#!'; then
  mv -f "$ORIG_BIN" "$BIN"
  codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true
  echo "已还原客户端原始可执行文件：$BIN"
fi

if [ -d "$APP_SUPPORT" ]; then
  rm -rf "$APP_SUPPORT"
  echo "已移除插件支持目录：$APP_SUPPORT"
fi

echo "卸载完成。如需恢复官方原始签名，可直接重新覆盖安装官方哔哩哔哩客户端。"
