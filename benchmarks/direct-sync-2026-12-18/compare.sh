#!/usr/bin/env bash
# Requires the resident FastWan draft model on loopback port 8000 and ffprobe.
set -eu
umask 077
work=$(mktemp -d)
echo "Saving measurements and samples in $work"
cd "$work"
cat >test.sh <<'SYNC'
set -e

body='{"model":"fastwan22-ti2v-5b-taehv","prompt":"A small red sailboat glides across a turquoise mountain lake at sunrise, gentle ripples spreading behind it, mist over the water, smooth cinematic tracking shot.","seed":7,"width":832,"height":480,"num_frames":121,"fps":24}'
for i in 0 1 2 3; do
  exec 3<>/dev/tcp/127.0.0.1/8000
  echo "$i start $EPOCHREALTIME"
  printf 'POST /v1/videos/sync HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: %s\r\n\r\n%s' "${#body}" "$body" >&3
  while IFS= read -r line <&3; do
    [[ $line == $'\r' ]] && break
    echo "$line"
  done
  echo "$i headers $EPOCHREALTIME"
  cat <&3 > sync$i.mp4
  echo "$i end $EPOCHREALTIME"
  exec 3>&-
  ffprobe -v error -show_entries stream=width,height,nb_frames,duration -of csv sync$i.mp4 || { head -c 350 sync$i.mp4; exit 1; }
  sha256sum sync$i.mp4
done
SYNC
cat >control.sh <<'JOBS'
set -e

http(){
  exec 3<>/dev/tcp/127.0.0.1/8000
  local data="$3"
  printf '%s %s HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: %s\r\n\r\n%s' "$1" "$2" "${#data}" "$data" >&3
  while IFS= read -r line <&3; do [[ $line == $'\r' ]] && break; done
  cat <&3
  exec 3>&-
}
for i in 1 2 3; do
  echo "$i start $EPOCHREALTIME"
  j=$(http POST /fv/v1/jobs '{"model":"fastwan22-ti2v-5b-taehv","prompt":"A small red sailboat glides across a turquoise mountain lake at sunrise, gentle ripples spreading behind it, mist over the water, smooth cinematic tracking shot.","seed":7,"num_frames":121,"fps":24,"size":"832x480"}')
  echo "$j"
  id=$(echo "$j"|grep -o '"id":"[^"]*"'|head -1|cut -d'"' -f4)
  test -n "$id"
  for k in {1..100}; do
    j=$(http GET "/fv/v1/jobs/$id")
    [[ "$j" == *'"succeeded"'* || "$j" == *'"failed"'* ]] && break
    sleep 1
  done
  echo "$i done $EPOCHREALTIME"
  echo "$j"
  url=$(echo "$j"|grep -o '"url":"[^"]*"'|head -1|cut -d'"' -f4|sed -E 's|^http[s]?://[^/]+||')
  test -n "$url"
  http GET "$url" >job$i.mp4
  echo "$i end $EPOCHREALTIME"
  ffprobe -v error -show_entries stream=width,height,nb_frames,duration -of csv job$i.mp4
  sha256sum job$i.mp4
done
JOBS
bash test.sh >report
bash control.sh >control
(

set -e
sed 's/for i in 0 1 2 3/for i in 1/' test.sh >s
sed 's/for i in 1 2 3/for i in 1/' control.sh >a
for color in blue green yellow black orange purple white gray pink gold;do
  case $color in blue|yellow|orange|white|pink) order="s a";; *) order="a s";;esac
  for api in $order;do
    echo "trial $color $api"
    sed "s/red sailboat/$color sailboat/g" "$api" >one.sh
    bash one.sh
    if [[ $api == s ]]; then cp sync1.mp4 "$color-sync.mp4"; else cp job1.mp4 "$color-job.mp4"; fi
  done
done
echo FINISHED
) >alt.log
for f in *-sync.mp4; do cmp "$f" "${f%-sync.mp4}-job.mp4"; done
echo "All ten matched"
