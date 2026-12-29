#!/usr/bin/env bash
# Takes every image of the README and of docs/guide from a real VS Code with SSH Lite installed, in containers.
#
#   npx vsce package -o docs/screenshots/vscode/ssh-lite.vsix
#   bash docs/screenshots/capture.sh          # writes docs/images and docs/images/guide
#   bash docs/screenshots/capture.sh terminal monitor   # only these guide scenes, see guide/guide.js
#   docker compose -f docs/screenshots/docker-compose.yml down -v
#
# A slow Debian mirror: DEBIAN_MIRROR=http://ftp.sg.debian.org bash docs/screenshots/capture.sh
set -euo pipefail
cd "$(dirname "$0")"
export MSYS_NO_PATHCONV=1 # Git Bash on Windows must not rewrite container paths
images=../images
in_vscode() { docker compose exec -T vscode "$@"; }

docker compose build ${DEBIAN_MIRROR:+--build-arg DEBIAN_MIRROR=$DEBIAN_MIRROR}
docker compose down -v
docker compose up -d
docker compose exec -T shop-media-01 sh -c 'cd /home/media && mkdir -p banners products &&
  for f in banners/summer-sale banners/free-shipping products/coffee-mug products/tote-bag products/notebook; do head -c 180000 /dev/zero > $f.jpg; done &&
  echo "Photos shown in the storefront." > README.txt && chown -R media .'

docker compose cp vscode/ssh-lite.vsix vscode:/home/node/ssh-lite.vsix
docker compose cp scenes vscode:/home/node/
in_vscode bash -c 'cp scenes/* . && mkdir -p .config/Code/User my-project out'
tar -C guide -cf - kit.js guide.js my-project | in_vscode tar -xf -
docker compose cp vscode/settings.json vscode:/home/node/.config/Code/User/settings.json
docker compose exec -d vscode bash -c 'bash start.sh > out/start.log 2>&1'
for _ in $(seq 60); do in_vscode curl -s 127.0.0.1:9222/json/version >/dev/null && break; sleep 1; done
sleep 6

if [ $# -eq 0 ]; then
  for scene in scenes/[0-9]*.js; do
    echo "== $scene"
    in_vscode timeout 150 node "$(basename "$scene")"
  done

  for name in files terminal monitor port-forward; do
    in_vscode ffmpeg -y -loglevel error -i out/$name.png -vf 'scale=1600:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=none' out/small-$name.png
    docker compose cp vscode:/home/node/out/small-$name.png $images/$name.png
  done
  in_vscode bash gif.sh demo
  in_vscode bash gif.sh search
  in_vscode bash gif.sh filter 1200 1760:1100:0:0 # closer, so that the names can be read
  for name in demo search filter; do docker compose cp vscode:/home/node/out/$name.gif $images/$name.gif; done
else
  in_vscode timeout 100 node 1-connect.js
fi

# The guide: one GIF per scene. A scene that fails leaves out/failed-<name>.png in the container.
mkdir -p $images/guide
for name in ${@:-$(in_vscode node -p "Object.keys(require('./guide.js')).join(' ')")}; do
  echo "== guide $name"
  # A backup that is compressed while the scene looks for the reason why the server is slow.
  [ "$name" != diagnose ] || docker compose exec -d -u deploy shop-web-01 timeout 60 sh -c 'xz -3 -T2 -c /dev/zero > /dev/null'
  in_vscode timeout 150 node guide.js "$name" || continue
  in_vscode bash gif.sh "$name"
  docker compose cp "vscode:/home/node/out/$name.gif" "$images/guide/$name.gif"
done
echo "Look at every image before you commit it."
