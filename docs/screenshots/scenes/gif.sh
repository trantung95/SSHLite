# gif.sh name [width] [crop]: recording to a small GIF, plus a contact sheet to check it
n=$1; w=${2:-1200}; crop=${3:-2240:1400:0:0}; cd /home/node/out
ffmpeg -y -loglevel error -i $n.mkv -vf "fps=12,mpdecimate,crop=$crop,scale=$w:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" -fps_mode vfr $n.raw.gif
gifsicle -O3 $n.raw.gif -o $n.gif 2>/dev/null
ffmpeg -y -loglevel error -i $n.mkv -vf "fps=1,scale=560:-1,tile=4x5" -frames:v 1 $n.sheet.png
ls -la $n.raw.gif $n.gif; ffprobe -v error -show_entries format=duration -of csv=p=0 $n.mkv; ffprobe -v error -show_entries format=duration -of csv=p=0 $n.gif
