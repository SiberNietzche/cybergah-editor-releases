#!/usr/bin/env bash
# Builds the ffmpeg + ffprobe pair bundled with the Linux and macOS apps.
#
# Pre-built static builds leave out the `whisper` filter (automatic subtitles), so
# this builds FFmpeg with exactly what the app uses: x264, VP9, WebP, MP3, Opus,
# Vorbis, whisper.cpp, plus NVENC (Linux) or VideoToolbox (macOS). Every library
# is linked statically; the result only needs the system C library.
#
# Usage: bash scripts/build-ffmpeg-desktop.sh [out-dir]
#   Linux x86_64 (Ubuntu 22.04: build-essential cmake nasm pkg-config curl git)
#   macOS arm64 or x86_64, natively on that architecture (brew: cmake nasm pkg-config)
set -euo pipefail

FFMPEG_VER=9.0.1
WHISPER_VER=v1.9.6
WORK=${WORK:-$HOME/cybergah-ffmpeg-desktop}
OUT=${1:-$WORK/out}
OS=$(uname -s)
ARCH=$(uname -m)
if [ "$OS" = Darwin ]; then
  JOBS=$(sysctl -n hw.ncpu)
  export MACOSX_DEPLOYMENT_TARGET=11.0
else
  JOBS=$(nproc)
fi

mkdir -p "$WORK/src" "$OUT"
OUT=$(cd "$OUT" && pwd)
cd "$WORK"
PREFIX="$WORK/prefix-$ARCH"
mkdir -p "$PREFIX"
export PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig"
export CFLAGS="-O2 -fPIC" CXXFLAGS="-O2 -fPIC"

fetch() { # url file
  [ -f "src/$2" ] && return 0
  curl -fL --retry 3 -o "src/$2.part" "$1"
  mv -f "src/$2.part" "src/$2"
}
stamp() { [ -f "$PREFIX/.$1" ]; }
done_() { touch "$PREFIX/.$1"; }

# --- x264 ------------------------------------------------------------------------
if ! stamp x264; then
  rm -rf x264 && git clone --depth 1 https://code.videolan.org/videolan/x264.git x264
  (cd x264 && ./configure --prefix="$PREFIX" --enable-static --enable-pic --disable-cli && make -j"$JOBS" && make install)
  done_ x264
fi

# --- libvpx ----------------------------------------------------------------------
if ! stamp vpx; then
  fetch https://github.com/webmproject/libvpx/archive/refs/tags/v1.15.0.tar.gz vpx.tar.gz
  rm -rf libvpx-1.15.0 && tar xf src/vpx.tar.gz
  (cd libvpx-1.15.0 && ./configure --prefix="$PREFIX" \
      --enable-pic --enable-static --disable-shared --disable-examples --disable-tools --disable-docs \
      --disable-unit-tests --enable-vp9-highbitdepth \
   && make -j"$JOBS" && make install)
  done_ vpx
fi

autotools() { # name url dir [extra configure args]
  local name=$1 url=$2 dir=$3; shift 3
  stamp "$name" && return
  fetch "$url" "$name.tar"
  rm -rf "$dir" && tar xf "src/$name.tar"
  # libvorbis' configure adds a linker flag current Apple linkers reject.
  [ "$OS" = Darwin ] && sed -i.bak 's/-force_cpusubtype_ALL//g' "$dir/configure"
  (cd "$dir" && ./configure --prefix="$PREFIX" --enable-static --disable-shared --with-pic "$@" \
     && make -j"$JOBS" && make install)
  done_ "$name"
}

autotools lame https://downloads.sourceforge.net/project/lame/lame/3.100/lame-3.100.tar.gz lame-3.100 --disable-frontend
autotools opus https://downloads.xiph.org/releases/opus/opus-1.5.2.tar.gz opus-1.5.2 --disable-doc --disable-extra-programs
autotools ogg https://downloads.xiph.org/releases/ogg/libogg-1.3.5.tar.gz libogg-1.3.5
autotools vorbis https://downloads.xiph.org/releases/vorbis/libvorbis-1.3.7.tar.gz libvorbis-1.3.7 --disable-examples --disable-docs
autotools webp https://storage.googleapis.com/downloads.webmproject.org/releases/webp/libwebp-1.6.0.tar.gz libwebp-1.6.0 \
  --disable-libwebpdemux --disable-png --disable-jpeg --disable-tiff --disable-gif --disable-wic --disable-sdl --disable-gl

# --- whisper.cpp (FFmpeg's whisper filter) ------------------------------------------
if ! stamp whisper; then
  rm -rf whisper.cpp && git clone --depth 1 --branch "$WHISPER_VER" https://github.com/ggml-org/whisper.cpp.git whisper.cpp
  GGML=(-DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_CCACHE=OFF)
  if [ "$OS" = Darwin ]; then
    if [ "$ARCH" = arm64 ]; then
      GGML+=(-DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON -DGGML_BLAS=ON)
    else
      GGML+=(-DGGML_METAL=OFF -DGGML_BLAS=ON -DGGML_AVX=ON -DGGML_AVX2=OFF -DGGML_FMA=OFF -DGGML_F16C=ON)
    fi
  else
    # Haswell (2013) and newer, the same baseline the Windows build uses.
    GGML+=(-DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON -DGGML_BMI2=ON)
  fi
  cmake -S whisper.cpp -B whisper.cpp/build -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$PREFIX" \
    -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DBUILD_SHARED_LIBS=OFF \
    -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=OFF -DWHISPER_BUILD_SERVER=OFF "${GGML[@]}"
  cmake --build whisper.cpp/build -j"$JOBS"
  cmake --install whisper.cpp/build
  done_ whisper
fi
# whisper.pc lists "-lggml -lggml-base -lwhisper", an order a static link can not
# resolve: whisper first, then ggml, its backends (cpu, metal, blas), then ggml-base.
BACKENDS=$(cd "$PREFIX/lib" && ls libggml-*.a | grep -v -- -base | sed -E 's/^lib(.*)\.a$/-l\1/' | tr '\n' ' ')
sed -i.bak -E "s|^Libs:.*|Libs: -L\${libdir} -lwhisper -lggml $BACKENDS -lggml-base|" "$PREFIX/lib/pkgconfig/whisper.pc"
grep '^Libs:' "$PREFIX/lib/pkgconfig/whisper.pc"

# --- FFmpeg ----------------------------------------------------------------------
EXTRA=()
if [ "$OS" = Darwin ]; then
  EXTRA+=(--enable-videotoolbox --enable-audiotoolbox --enable-zlib)
  LIBS="-lc++ -framework Accelerate -framework Foundation -framework Metal -framework MetalKit"
  LDFLAGS="-L$PREFIX/lib"
else
  if ! stamp nvcodec; then
    rm -rf nv-codec-headers && git clone --depth 1 --branch n12.1.14.0 https://github.com/FFmpeg/nv-codec-headers.git
    make -C nv-codec-headers PREFIX="$PREFIX" install
    done_ nvcodec
  fi
  EXTRA+=(--enable-ffnvcodec --enable-nvenc --enable-zlib)
  LIBS="-lstdc++ -lpthread -ldl -lm"
  LDFLAGS="-L$PREFIX/lib -static-libstdc++ -static-libgcc"
fi

fetch "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VER.tar.xz" "ffmpeg-$FFMPEG_VER.tar.xz"
rm -rf "ffmpeg-$FFMPEG_VER" && tar xf "src/ffmpeg-$FFMPEG_VER.tar.xz"
cd "ffmpeg-$FFMPEG_VER"
./configure \
  --prefix="$WORK/ffmpeg-install-$ARCH" \
  --pkg-config-flags=--static \
  --extra-cflags="-I$PREFIX/include" --extra-ldflags="$LDFLAGS" --extra-libs="$LIBS" \
  --enable-gpl --enable-version3 --enable-static --disable-shared \
  --disable-doc --disable-ffplay --disable-debug --disable-autodetect \
  --enable-libx264 --enable-libvpx --enable-libmp3lame --enable-libopus --enable-libvorbis --enable-libwebp \
  --enable-whisper "${EXTRA[@]}" \
  || { tail -50 ffbuild/config.log; exit 1; }
make -j"$JOBS"
strip ffmpeg ffprobe
cp -f ffmpeg ffprobe "$OUT/"
cp -f COPYING.GPLv3 "$OUT/FFMPEG-LICENSE.txt"
cat > "$OUT/FFMPEG-README.txt" <<TXT
FFmpeg $FFMPEG_VER ($OS $ARCH), built by scripts/build-ffmpeg-desktop.sh of CYBERGAH EDITOR.
Licence: GPL v3 (see LICENSE.txt). Source: https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VER.tar.xz
Libraries: x264, libvpx, LAME, Opus, Vorbis, libwebp, whisper.cpp $WHISPER_VER.
TXT
# (No "| grep -q": with pipefail its early exit fails the pipe.)
./ffmpeg -hide_banner -filters > filters.txt
grep -q whisper filters.txt || { echo "whisper filter missing"; exit 1; }
echo "BUILT: $OUT"
ls -la "$OUT"
