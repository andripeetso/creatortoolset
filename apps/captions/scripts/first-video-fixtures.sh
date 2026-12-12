#!/usr/bin/env bash
# Generate the optional first-video media cases in a fresh external scratch directory.
# Inputs are two short speech recordings in that directory, voice.aiff and es.aiff.
# The English recording begins with "Today", the Spanish one with "Buenos días".
# Run from apps/captions with SETUP_MEDIA_DIR set to the same directory as the tests.
set -euo pipefail
out=${SETUP_MEDIA_DIR:?Set SETUP_MEDIA_DIR to the directory containing both speech files}
encode() {
  ffmpeg -hide_banner -loglevel error -n "$@"
}
for lang in voice es; do
  encode -stream_loop -1 -i public/Dawn.mp4 -i "$out/$lang.aiff" -map 0:v -map 1:a \
    -vf scale=360:640 -af apad -c:v libx264 -preset veryfast -crf 22 -c:a aac -t 20 "$out/$lang.mp4"
done
# Store the picture sideways like a phone, then signal how to display it upright.
encode -i "$out/es.mp4" -vf 'scale=640:-2,crop=640:360,transpose=clock' -c:v libx264 -preset veryfast -c:a copy "$out/sideways.mp4"
encode -display_rotation:v:0 90 -i "$out/sideways.mp4" -c copy "$out/rotate.mp4"
encode -stream_loop -1 -i public/Dawn.mp4 -vf 'scale=360:640,select=not(mod(n\,2))+lt(mod(t\,10)\,4)' \
  -fps_mode vfr -t 65 -c:v libx264 -crf 23 -preset veryfast -c:a aac "$out/long.mp4"
sound_case() {
  encode -i public/Dawn.mp4 -f lavfi -i "$2" -t 5 -map 0:v -map 1:a -c:v libx264 -preset veryfast -crf 21 -c:a aac "$out/$1.mp4"
}
sound_case quiet 'anullsrc=r=48000'
sound_case tones 'aevalsrc=0.12*sin(2*PI*(330+110*floor(mod(2*t\,4)))*t):s=48000'
sound_case noise 'anoisesrc=color=pink:amplitude=0.04:seed=23'
encode -i "$out/voice.mp4" -t 5 -map 0 -c copy -bsf:a 'noise=amount=-1' "$out/damaged.mp4"
