#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
APP_SUPPORT="$HOME/Library/Application Support/bili-app-glass"
LAUNCH_AGENTS="$HOME/Library/LaunchAgents"
PLIST="$LAUNCH_AGENTS/com.blg.bilibili.glass.plist"
LABEL="com.blg.bilibili.glass"
UID_NUM="$(id -u)"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "仅支持 macOS 系统。" >&2
  exit 1
fi

if [ ! -d "/Applications/哔哩哔哩.app" ]; then
  echo "提示：未在 /Applications/哔哩哔哩.app 检测到官方客户端，安装仍会继续，安装客户端后守护会自动生效。"
fi

mkdir -p "$APP_SUPPORT" "$LAUNCH_AGENTS"

cp "$ROOT/cdp.py" "$ROOT/inject.py" "$ROOT/payload.js" "$ROOT/tag_service.py" "$ROOT/watch.py" "$APP_SUPPORT/"
chmod 644 "$APP_SUPPORT/cdp.py" "$APP_SUPPORT/payload.js"
chmod 755 "$APP_SUPPORT/inject.py" "$APP_SUPPORT/tag_service.py" "$APP_SUPPORT/watch.py"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/python3</string>
    <string>${APP_SUPPORT}/watch.py</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${APP_SUPPORT}/launchd.log</string>
  <key>StandardErrorPath</key>
  <string>${APP_SUPPORT}/launchd.err.log</string>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
EOF

launchctl bootout "gui/${UID_NUM}" "$PLIST" >/dev/null 2>&1 || true
launchctl bootstrap "gui/${UID_NUM}" "$PLIST"

echo "安装完成："
echo "  脚本目录：$APP_SUPPORT"
echo "  守护配置：$PLIST"
echo "若哔哩哔哩客户端当前已在运行，请完全退出后重新打开即可生效。"
