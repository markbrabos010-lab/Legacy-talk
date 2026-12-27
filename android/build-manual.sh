#!/usr/bin/env bash
# Manual APK build without Gradle.
#
# Why: in the workspace where this APK was first built, the sandbox network
# policy blocks the loopback socket Gradle uses to talk to its daemon
# ("Could not receive a message from the daemon"), so no Gradle build can
# run there. On a normal machine ./build.sh (Gradle) is the canonical path
# and produces the same app. This script is the proven fallback:
#   aapt2 (resources+manifest) -> kotlinc -> d8 -> zipalign -> apksigner
#
# Toolchain layout (all inside ./.toolchain, gitignored):
#   jdk/            Temurin JDK 17
#   sdk/            Android SDK platform 35 + build-tools 35.0.0
#   deps/           kotlin-compiler.zip, okhttp.jar, okio.jar, webrtc.aar,
#                   junit.jar, hamcrest.jar, json.jar
# See README.md for the exact download URLs.
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$PWD"
TC="$PWD/.toolchain"
export JAVA_HOME="$TC/jdk"
export PATH="$JAVA_HOME/bin:$PATH"
export LANG=C.UTF-8 LC_ALL=C.UTF-8
BT="$TC/sdk/build-tools/35.0.0"
ANDROID_JAR="$TC/sdk/platforms/android-35/android.jar"
OUT="$PWD/build/manual"
rm -rf "$OUT"
mkdir -p "$OUT/gen" "$OUT/classes" "$OUT/dex" "$OUT/apk"

# --- unpack compiler + webrtc classes ---
[ -d "$TC/kotlinc" ] || { mkdir -p "$TC/kotlinc"; unzip -q "$TC/deps/kotlin-compiler.zip" -d "$TC/kotlinc"; }
KOTLINC="$TC/kotlinc/kotlinc/bin/kotlinc"
KOTLIN_STDLIB="$TC/kotlinc/kotlinc/lib/kotlin-stdlib.jar"
[ -f "$TC/deps/webrtc-classes.jar" ] || unzip -p "$TC/deps/webrtc.aar" classes.jar > "$TC/deps/webrtc-classes.jar"

# --- resources + manifest -> R.java + unsigned APK skeleton ---
# Gradle injects the package from the namespace; aapt2 needs it in the file.
sed 's|<manifest |<manifest package="com.legacytalk.app" |' \
  app/src/main/AndroidManifest.xml > "$OUT/AndroidManifest.xml"
"$BT/aapt2" compile --dir app/src/main/res -o "$OUT/res.zip"
"$BT/aapt2" link \
  -o "$OUT/apk/unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$OUT/AndroidManifest.xml" \
  --java "$OUT/gen" \
  --min-sdk-version 26 --target-sdk-version 35 \
  --version-code 1 --version-name 1.0 \
  "$OUT/res.zip"

# --- compile Kotlin (+ generated R.java) ---
CP="$ANDROID_JAR:$TC/deps/okhttp.jar:$TC/deps/okio.jar:$TC/deps/webrtc-classes.jar"
find app/src/main/java -name '*.kt' > "$OUT/sources.txt"
find "$OUT/gen" -name '*.java' >> "$OUT/sources.txt"
JAVA_OPTS="-Xmx768m -Dfile.encoding=UTF-8" "$KOTLINC" -cp "$CP" -jvm-target 11 -d "$OUT/classes" @"$OUT/sources.txt"

# --- dex (app + runtime deps) ---
"$BT/d8" --min-api 26 --lib "$ANDROID_JAR" --output "$OUT/dex" \
  $(find "$OUT/classes" -name '*.class') \
  "$TC/deps/okhttp.jar" "$TC/deps/okio.jar" "$TC/deps/webrtc-classes.jar" "$KOTLIN_STDLIB"

# --- assemble APK: dex + native libs (ARM only) ---
cd "$OUT/apk"
cp "$OUT/dex/classes.dex" .
mkdir -p lib/arm64-v8a lib/armeabi-v7a
unzip -p "$TC/deps/webrtc.aar" jni/arm64-v8a/libjingle_peerconnection_so.so > lib/arm64-v8a/libjingle_peerconnection_so.so
unzip -p "$TC/deps/webrtc.aar" jni/armeabi-v7a/libjingle_peerconnection_so.so > lib/armeabi-v7a/libjingle_peerconnection_so.so
zip -q unsigned.apk classes.dex
zip -q -0 unsigned.apk lib/arm64-v8a/libjingle_peerconnection_so.so lib/armeabi-v7a/libjingle_peerconnection_so.so
"$BT/zipalign" -f -p 4 unsigned.apk aligned.apk

# --- sign (debug key; declared in README, replace for a public release) ---
KEYSTORE="$TC/debug.keystore"
if [ ! -f "$KEYSTORE" ]; then
  "$JAVA_HOME/bin/keytool" -genkeypair -keystore "$KEYSTORE" -storepass android -keypass android \
    -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Android Debug,O=Legacy Talk,C=IQ" >/dev/null 2>&1
fi
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android \
  --out "$ROOT/../LegacyTalk.apk" aligned.apk
"$BT/apksigner" verify --verbose "$ROOT/../LegacyTalk.apk" | head -5
ls -lh "$ROOT/../LegacyTalk.apk"
