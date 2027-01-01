#!/usr/bin/env bash
# Builds the Android app (Git Bash on Windows): a signed .aab for Google Play and a
# signed .apk for direct installation, in src-tauri/target/android. Both hold the
# 64-bit and the 32-bit (older, cheaper phones) code.
# Usage: bash scripts/build-android.sh        (keystore: ~/.cybergah)
set -euo pipefail
cd "$(dirname "$0")/.."
export ANDROID_HOME="${ANDROID_HOME:-$LOCALAPPDATA/Android/Sdk}" NDK_HOME="${NDK_HOME:-$LOCALAPPDATA/Android/Sdk/ndk/29.0.14206865}"
K="$USERPROFILE/.cybergah"; OUT=src-tauri/target/android; G=src-tauri/gen/android
# The phone app has its own version: Google Play wants a higher one for every upload.
V=$(node -p "require('./src-tauri/tauri.android.conf.json').version"); NAME="CYBERGAH-EDITOR_${V}"
mark=$(mktemp); mkdir -p "$OUT"
for t in "aarch64 aarch64-linux-android arm64-v8a" "armv7 armv7-linux-androideabi armeabi-v7a"; do
  read -r target triple abi <<< "$t"
  [ -f "src-tauri/ffmpeg-android/$abi/libffmpeg.so" ] || { echo "no FFmpeg for $abi: run scripts/build-ffmpeg-android.sh"; exit 1; }
  SO=src-tauri/target/$triple/release/libkurgu_lib.so
  # The last step (a symlink) fails without Windows' developer mode; the library is built by then.
  npx tauri android build --apk --target "$target" --ci || true
  [ "$SO" -nt "$mark" ] || { echo "the native library for $abi was not built"; exit 1; }
  # Packages are public: no path with this computer's user name (src-tauri/.cargo/config.toml remaps it).
  if grep -aqiE "users[\\/]+$USERNAME" "$SO"; then echo "the library for $abi holds this computer's user folder"; exit 1; fi
  mkdir -p "$G/app/src/main/jniLibs/$abi"
  cp "$SO" "$G/app/src/main/jniLibs/$abi/"
done
(cd $G && ./gradlew.bat bundleUniversalRelease assembleUniversalRelease -x rustBuildUniversalRelease -PabiList=arm64-v8a,armeabi-v7a -ParchList=arm64,arm -PtargetList=aarch64,armv7 -q)
BT=$(ls -d "$LOCALAPPDATA/Android/Sdk/build-tools/"* | tail -1)
"$BT/zipalign.exe" -f -P 16 4 "$(ls -t $G/app/build/outputs/apk/universal/release/*.apk | head -1)" "$OUT/tmp.apk"
"$BT/apksigner.bat" sign --ks "$K/cybergah-release.jks" --ks-key-alias cybergah --ks-pass "file:$K/keystore-password.txt" --out "$OUT/${NAME}_android.apk" "$OUT/tmp.apk"
rm -f "$OUT/tmp.apk"
cp "$(ls -t $G/app/build/outputs/bundle/universalRelease/*.aab | head -1)" "$OUT/$NAME.aab"
jarsigner -sigalg SHA256withRSA -digestalg SHA-256 -keystore "$K/cybergah-release.jks" -storepass:file "$K/keystore-password.txt" "$OUT/$NAME.aab" cybergah > /dev/null
ls -la "$OUT"/$NAME*
