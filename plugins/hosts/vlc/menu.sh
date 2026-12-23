#!/usr/bin/env bash
# The extension in VLC's own window, which run.sh stands in for.
#
#   menu.sh <video> <result directory>
#
# VLC lists an extension only if its scan can read the file, so the first check is
# VLC's log of that scan, on Linux and Windows. With xdotool there, the extension is
# then opened from the View menu, and its settings after it: both windows have to
# appear. It must be the only extension installed, so that it is the menu's last entry.
set -u
video="$1"
out="$2"
vlc="${VLC:-vlc}"
here="$(cd "$(dirname "$0")" && pwd)"
log="$out/menu.log"
mkdir -p "$out"

if command -v cygpath > /dev/null 2>&1; then
  extensions="$(cygpath -u "$APPDATA")/vlc/lua/extensions"
  logfile="$(cygpath -w "$log")"
else
  extensions="$HOME/.local/share/vlc/lua/extensions"
  logfile="$log"
fi
mkdir -p "$extensions"
cp "$here/../../vlc/subtitledb.lua" "$extensions/"

# vlc <arguments>: the Qt interface, with its log in a file.
start() {
  timeout 120 "$vlc" -I qt --no-qt-privacy-ask --vout dummy --aout dummy --file-logging \
    --logfile "$logfile" --log-verbose 2 "$@" < /dev/null > "$out/menu.out" 2>&1
}

fail() {
  echo "  FAIL: $1"
  grep -i 'extension\|lua' "$log" | tail -20
  exit 1
}

rm -f "$log"
start --stop-time 3 "$video" vlc://quit
grep -iE 'subtitledb.lua (has the following capability|went)|(Error loading|Error while running) script .*subtitledb' "$log" \
  | sed 's/^/  /'
grep -q 'subtitledb.lua has the following capability flags' "$log" \
  || fail "VLC's scan could not read the extension, so the View menu does not list it"

if ! command -v xdotool > /dev/null 2>&1; then
  [ "$(uname -s)" != Linux ] || fail "xdotool is missing, so the windows went unopened"
  exit 0
fi

# shown <title>: wait for a window of exactly that title.
shown() {
  for _ in $(seq 40); do
    xdotool search --onlyvisible --name "^$1\$" > /dev/null 2>&1 && return 0
    sleep 0.5
  done
  import -window root "$out/menu.png" 2> /dev/null
  return 1
}

# view <keys>: open the main window's View menu and press keys in it.
view() {
  xdotool search --onlyvisible --name 'VLC media player$' windowactivate --sync
  sleep 1
  xdotool key alt+i
  for key in "$@"; do sleep 0.5; xdotool key "$key"; done
}

start --loop "$video" &
trap 'pkill -P $! 2> /dev/null' EXIT
shown '.*VLC media player' || fail "VLC's window never opened"
view Up Return
shown 'SubtitleDB' || fail "View > Subtitles from SubtitleDB opened no window"
echo "  the window opened from the View menu"
# Once it is open its entry is a submenu: the window, then the settings.
view Up Right Down Return
shown 'SubtitleDB settings' || fail "its Settings entry opened no window"
echo "  the settings window opened"
# VLC draws a window whose code failed halfway, so its title is not enough.
sleep 1
pkill -P $! 2> /dev/null
sleep 1
! grep -iE 'Error while running script .*subtitledb' "$log" \
  || fail "a window opened, and its code failed"
