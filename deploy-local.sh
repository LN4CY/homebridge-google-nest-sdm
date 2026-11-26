#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

npm run build

FFMPEG_BIN="/usr/lib/node_modules/homebridge-google-nest-sdm/node_modules/ffmpeg-for-homebridge/ffmpeg"
FFMPEG_BAK=""
if [ -x "$FFMPEG_BIN" ]; then
    FFMPEG_BAK="$(mktemp)"
    cp "$FFMPEG_BIN" "$FFMPEG_BAK"
fi

TGZ="$(npm pack | tail -n 1)"
trap 'rm -f "$TGZ" "${FFMPEG_BAK:-}"' EXIT

sudo npm install -g "./$TGZ"

if ! /usr/local/bin/ffmpeg -version >/dev/null 2>&1; then
    if [ -n "$FFMPEG_BAK" ] && [ -f "$FFMPEG_BAK" ]; then
        sudo mkdir -p "$(dirname "$FFMPEG_BIN")"
        sudo cp "$FFMPEG_BAK" "$FFMPEG_BIN"
        sudo chmod 755 "$FFMPEG_BIN"
    elif [ -f /usr/lib/node_modules/homebridge-google-nest-sdm/node_modules/ffmpeg-for-homebridge/install.js ]; then
        sudo node /usr/lib/node_modules/homebridge-google-nest-sdm/node_modules/ffmpeg-for-homebridge/install.js
    fi
fi

/usr/local/bin/ffmpeg -version | head -n 2
sudo systemctl restart homebridge
sleep 6
systemctl status homebridge --no-pager -n 15
