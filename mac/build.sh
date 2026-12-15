#!/bin/sh
set -eu
[ "$(uname -s)" = Darwin ] || { echo "The Mac home launcher builds on macOS only." >&2; exit 2; }
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
OUT=${1:?usage: mac/build.sh <out>}
APP="$OUT/Your Canvas.app"
BIN="$APP.new/Contents/MacOS/yourcanvas-home"
FLAGS="-O2 -Wall -Werror -mmacosx-version-min=13.0"
rm -rf "$APP.new"
mkdir -p "$APP.new/Contents/MacOS"
# shellcheck disable=SC2086
${YC_HOME_CC:-clang} $FLAGS -o "$BIN" "$HERE/home-launcher.c"
cp "$HERE/Info.plist" "$APP.new/Contents/Info.plist"
# macOS keeps the Local Network grant by the launcher's UUID: it comes from the launcher's own sources, not the toolchain.
# Deliberate: the same sources built by two toolchains share one UUID (TN3178 waived: no dSYM, no symbolication here).
uuid=$( { cat "$HERE/home-launcher.c" "$HERE/Info.plist"; printf '%s' "$FLAGS"; } | shasum -a 256 | cut -c1-32)
perl -e '
  my ($file, $hex) = @ARGV;
  open my $fh, "+<:raw", $file or die "$file: $!\n";
  read $fh, my $header, 32;
  my ($magic, undef, undef, undef, $count) = unpack "V5", $header;
  die "$file is not a thin 64-bit Mach-O\n" unless $magic == 0xfeedfacf;
  my $at = 32;
  for (1 .. $count) {
    seek $fh, $at, 0;
    read $fh, my $command, 8;
    my ($kind, $size) = unpack "V2", $command;
    if ($kind == 0x1b) {
      my @b = map { hex } unpack "(A2)16", $hex;
      $b[6] = ($b[6] & 0x0f) | 0x50;
      $b[8] = ($b[8] & 0x3f) | 0x80;
      seek $fh, $at + 8, 0;
      print $fh pack "C16", @b;
      close $fh or die "$file: $!\n";
      exit 0;
    }
    $at += $size;
  }
  die "$file has no LC_UUID\n";
' "$BIN" "$uuid"
codesign -s - --force "$APP.new" 2> /dev/null
rm -rf "$APP"
mv "$APP.new" "$APP"
echo "home launcher: $APP"
