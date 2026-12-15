#!/bin/sh
# On a Mac the rpath also finds libkrunfw for libkrun's own dlopen: a signed program ignores DYLD_* variables.
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
OUT=${1:-${YCE_MACHINE:-$HOME/.cache/yce-machine}}
mkdir -p "$OUT/bin"
if [ "$(uname -s)" = Darwin ]; then
  if [ -n "${YCE_LIBKRUN:-}" ]; then
    KRUN=$YCE_LIBKRUN
    RPATH=@executable_path/$(perl -MFile::Spec -MCwd=abs_path -e 'print File::Spec->abs2rel(abs_path($ARGV[0]), abs_path($ARGV[1]))' "$KRUN/lib" "$OUT/bin")
  else
    BREW=$(brew --prefix 2> /dev/null || echo /opt/homebrew)
    KRUN=$BREW/opt/libkrun RPATH=$BREW/lib
  fi
  clang -O2 -Wall -Werror -o "$OUT/bin/yce-machine-launch.new" "$HERE/launcher.c" -I"$KRUN/include" -L"$KRUN/lib" -lkrun -Wl,-rpath,"$RPATH"
  codesign -s - --force --entitlements "$HERE/launcher.entitlements" "$OUT/bin/yce-machine-launch.new" 2> /dev/null
else
  KRUN=${YCE_LIBKRUN:-${YCE_AGENTVM:-$HOME/.cache/yce-agentvm}/libkrun}
  # An rpath of the old kind (DT_RPATH): libkrun's own dlopen of libkrunfw searches it too.
  RPATH='$ORIGIN/'$(realpath -m --relative-to="$OUT/bin" "$KRUN/lib64")
  cc -O2 -Wall -Werror -o "$OUT/bin/yce-machine-launch.new" "$HERE/launcher.c" -I"$KRUN/include" -L"$KRUN/lib64" -lkrun \
    -lpthread -Wl,--disable-new-dtags,-rpath,"$RPATH"
fi
mv -f "$OUT/bin/yce-machine-launch.new" "$OUT/bin/yce-machine-launch"
echo "launcher: $OUT/bin/yce-machine-launch"
