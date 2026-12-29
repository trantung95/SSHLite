#!/bin/bash
# sheets.sh folder scene...: record scenes, then make one contact sheet per scene in a new folder.
d=$1; shift; mkdir -p "$d" out
for n in "$@"; do
  timeout 150 node guide.js "$n" || cp "out/failed-$n.png" "$d/" 2>/dev/null
  echo "$n $(ffprobe -v error -show_entries format=duration -of csv=p=0 "out/$n.mkv")s"
  ffmpeg -y -loglevel error -i "out/$n.mkv" -vf 'fps=0.7,crop=2240:1260:0:0,scale=640:-1,tile=3x6' -frames:v 1 "$d/$n.png"
done
