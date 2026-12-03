#!/bin/sh
set -eu
export HOME=/config DISPLAY=:3
export LANG=zh_CN.UTF-8 LANGUAGE=zh_CN:zh:en TZ=Asia/Shanghai
export XDG_RUNTIME_DIR=/tmp/woc-file-runtime
export XDG_CONFIG_HOME=/config/.config/woc-file-screen
export XDG_CACHE_HOME=/config/.cache/woc-file-screen
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
/usr/local/bin/Xvnc :3 -DLP_ClipTypes text/html -PublicIP 127.0.0.1 -disableBasicAuth -SecurityTypes None -NeverShared -geometry 1024x768 -sslOnly 0 -RectThreads 0 -websocketPort 16903 -interface 127.0.0.1 -httpd /usr/share/kasmvnc/www &
xpid=$!
trap 'kill "$xpid" 2>/dev/null || true' EXIT INT TERM
i=0
until [ -S /tmp/.X11-unix/X3 ] && xdpyinfo -display :3 >/dev/null 2>&1; do
  kill -0 "$xpid" 2>/dev/null || exit 1
  i=$((i + 1)); [ "$i" -lt 40 ] || exit 1
  sleep 0.25
done
# Sync global display quality (standard=96 DPI, hd=192 DPI) into file-screen :3
DPI=96
if [ "$(cat /config/.woc-display-quality 2>/dev/null || true)" = "hd" ]; then
  DPI=192
fi
printf 'Xft.dpi: %s\n' "$DPI" | xrdb -merge >/dev/null 2>&1 || true
if [ -f /config/.xsettingsd ] && command -v xsettingsd >/dev/null 2>&1; then
  xsettingsd --config=/config/.xsettingsd >/tmp/woc-file-xsettingsd.log 2>&1 &
fi
openbox >/tmp/woc-file-openbox.log 2>&1 &
mkdir -p "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"
if [ ! -f "$XDG_CONFIG_HOME/mimeapps.list" ]; then
  cp /usr/local/share/woc-file-screen/mimeapps.list "$XDG_CONFIG_HOME/mimeapps.list"
fi
mkdir -p "$XDG_CONFIG_HOME/tumbler"
if [ ! -f "$XDG_CONFIG_HOME/tumbler/tumbler.rc" ]; then
  cp /usr/local/share/woc-file-screen/tumbler.rc "$XDG_CONFIG_HOME/tumbler/tumbler.rc"
fi
xfconf-query -c thunar -p /misc-thumbnail-mode -n -t string -s THUNAR_THUMBNAIL_MODE_ALWAYS 2>/dev/null || \
  xfconf-query -c thunar -p /misc-thumbnail-mode -s THUNAR_THUMBNAIL_MODE_ALWAYS
while kill -0 "$xpid" 2>/dev/null; do
  thunar /config/Desktop >/tmp/woc-thunar.log 2>&1 || true
  sleep 2
done
exit 1
