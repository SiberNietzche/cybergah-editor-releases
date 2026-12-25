#!/usr/bin/env bash
# Builds a static-codec ffmpeg + ffprobe command-line pair for Android
# (run inside Linux / WSL). Output: $OUT/ffmpeg and $OUT/ffprobe, which the
# Android build ships as lib/<abi>/libffmpeg.so and libffprobe.so so that
# Android extracts them to the app's native library folder, where they may run.
#
# Usage: [ABI=arm64-v8a|armeabi-v7a] bash scripts/build-ffmpeg-android.sh [out-dir]
set -euo pipefail

API=24
NDK_VER=r27c
# 7.1 fails on phone videos whose frames report a different colour matrix than
# the stream header ("Invalid color space"); 9.0 handles them, as on desktop.
FFMPEG_VER=9.0.1
WORK=${WORK:-$HOME/cybergah-ffmpeg-android}
ABI=${ABI:-arm64-v8a}
JOBS=${JOBS:-$(nproc)}
case $ABI in
  arm64-v8a) # built directly in $WORK
    B=$WORK HOST=aarch64-linux-android CLANG=aarch64-linux-android VPX=arm64-android-gcc
    FF="--arch=aarch64 --cpu=armv8-a" ;;
  armeabi-v7a) # older and cheaper phones with a 32-bit Android
    B=$WORK/$ABI HOST=arm-linux-androideabi CLANG=armv7a-linux-androideabi VPX=armv7-android-gcc
    FF="--arch=arm --cpu=armv7-a --enable-neon --enable-thumb" ;;
  *) echo "unknown ABI $ABI"; exit 1 ;;
esac
OUT=${1:-$B/out}

mkdir -p "$WORK/src" "$B" "$OUT"
cd "$WORK"

fetch() { # url file
  [ -f "$WORK/src/$2" ] && return 0
  curl -fL --retry 3 -o "$WORK/src/$2.part" "$1"
  mv -f "$WORK/src/$2.part" "$WORK/src/$2"
}

# --- Android NDK (Linux) -----------------------------------------------------
if [ ! -d "android-ndk-$NDK_VER" ]; then
  fetch "https://dl.google.com/android/repository/android-ndk-$NDK_VER-linux.zip" ndk.zip
  # Python's extractall drops symlinks and permissions; the NDK needs both.
  python3 - <<'PY'
import os, stat, zipfile
with zipfile.ZipFile("src/ndk.zip") as z:
    for i in z.infolist():
        mode = i.external_attr >> 16
        if stat.S_ISLNK(mode):
            os.makedirs(os.path.dirname(i.filename), exist_ok=True)
            if os.path.lexists(i.filename):
                os.remove(i.filename)
            os.symlink(z.read(i).decode(), i.filename)
        else:
            z.extract(i, ".")
            if mode and not i.is_dir():
                os.chmod(i.filename, stat.S_IMODE(mode))
PY
fi
TC="$WORK/android-ndk-$NDK_VER/toolchains/llvm/prebuilt/linux-x86_64"
SYSROOT="$TC/sysroot"
export CC="$TC/bin/$CLANG$API-clang" CXX="$TC/bin/$CLANG$API-clang++"
export AR="$TC/bin/llvm-ar" RANLIB="$TC/bin/llvm-ranlib" STRIP="$TC/bin/llvm-strip" NM="$TC/bin/llvm-nm"
export AS="$CC" LD="$CC"
PREFIX="$B/prefix"
export PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig" PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig"
export CFLAGS="-O2 -fPIC" CXXFLAGS="-O2 -fPIC"
mkdir -p "$PREFIX"
cd "$B"

stamp() { [ -f "$PREFIX/.$1" ]; }
done_() { touch "$PREFIX/.$1"; }

# --- x264 ------------------------------------------------------------------------
if ! stamp x264; then
  rm -rf x264 && git clone --depth 1 https://code.videolan.org/videolan/x264.git x264
  # A speed test that reads the processor's counters; it can crash and gains nothing on current phones.
  sed -i '/flags |= x264_cpu_fast_neon_mrc_test/d' x264/common/cpu.c
  (cd x264 && ./configure --prefix="$PREFIX" --host=$HOST --cross-prefix="$TC/bin/llvm-" --sysroot="$SYSROOT"       --enable-static --enable-pic --disable-cli)
  (cd x264 && make -j"$JOBS" && make install)
  done_ x264
fi

# --- libvpx ----------------------------------------------------------------------
if ! stamp vpx; then
  fetch https://github.com/webmproject/libvpx/archive/refs/tags/v1.15.0.tar.gz vpx.tar.gz
  rm -rf libvpx-1.15.0 && tar xf "$WORK/src/vpx.tar.gz"
  (cd libvpx-1.15.0 && CROSS="$TC/bin/llvm-" LD="$CC" ./configure --prefix="$PREFIX" --target=$VPX \
      --enable-pic --enable-static --disable-shared --disable-examples --disable-tools --disable-docs \
      --disable-unit-tests --disable-webm-io --disable-libyuv --enable-vp9-highbitdepth \
   && make -j"$JOBS" && make install)
  done_ vpx
fi

autotools() { # name url dir [extra configure args]
  local name=$1 url=$2 dir=$3; shift 3
  stamp "$name" && return
  fetch "$url" "$name.tar"
  rm -rf "$dir" && tar xf "$WORK/src/$name.tar"
  (cd "$dir" && ./configure --prefix="$PREFIX" --host=$HOST --enable-static --disable-shared --with-pic "$@" \
     && make -j"$JOBS" && make install)
  done_ "$name"
}

autotools lame https://downloads.sourceforge.net/project/lame/lame/3.100/lame-3.100.tar.gz lame-3.100 --disable-frontend
autotools opus https://downloads.xiph.org/releases/opus/opus-1.5.2.tar.gz opus-1.5.2 --disable-doc --disable-extra-programs
autotools ogg https://downloads.xiph.org/releases/ogg/libogg-1.3.5.tar.gz libogg-1.3.5
autotools vorbis https://downloads.xiph.org/releases/vorbis/libvorbis-1.3.7.tar.gz libvorbis-1.3.7 --disable-examples --disable-docs

# --- FFmpeg ----------------------------------------------------------------------
fetch "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VER.tar.xz" "ffmpeg-$FFMPEG_VER.tar.xz"
rm -rf "ffmpeg-$FFMPEG_VER" && tar xf "$WORK/src/ffmpeg-$FFMPEG_VER.tar.xz"
cd "ffmpeg-$FFMPEG_VER"
./configure \
  --prefix="$B/ffmpeg-install" \
  --target-os=android $FF --enable-cross-compile \
  --cc="$CC" --cxx="$CXX" --ar="$AR" --ranlib="$RANLIB" --strip="$STRIP" --nm="$NM" \
  --sysroot="$SYSROOT" --pkg-config=pkg-config --pkg-config-flags=--static \
  --extra-cflags="-I$PREFIX/include -fPIC" --extra-ldflags="-L$PREFIX/lib -pie -Wl,-z,max-page-size=16384" --extra-libs="-lm" \
  --enable-gpl --enable-version3 --enable-static --disable-shared --enable-pic \
  --disable-doc --disable-ffplay --disable-debug --disable-autodetect \
  --enable-zlib --enable-libx264 --enable-libvpx --enable-libmp3lame --enable-libopus --enable-libvorbis
make -j"$JOBS"
"$STRIP" ffmpeg ffprobe
cp -f ffmpeg ffprobe "$OUT/"
cp -f COPYING.GPLv3 "$OUT/FFMPEG-LICENSE.txt"
echo "BUILT: $OUT"
ls -la "$OUT"
