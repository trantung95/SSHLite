#!/bin/bash
# Install the packaged extension, then open VS Code on a virtual screen at twice
# the normal pixel density. The DevTools port is only reachable in the container.
set -eu
APP=/opt/VSCode-linux-x64
export DONT_PROMPT_WSL_INSTALL=1 # Docker Desktop on Windows runs on a WSL kernel
"$APP/bin/code" --no-sandbox --install-extension ~/ssh-lite.vsix --force
Xvfb :9 -screen 0 2240x1400x24 >/dev/null 2>&1 &
export DISPLAY=:9 XCURSOR_THEME=DMZ-White XCURSOR_SIZE=48
sleep 1
openbox >/dev/null 2>&1 &
exec "$APP/code" --no-sandbox --disable-gpu --force-device-scale-factor=2 \
  --password-store=basic --remote-debugging-port=9222 --remote-allow-origins='*' \
  --skip-welcome --skip-release-notes --disable-telemetry --new-window ~/my-project
