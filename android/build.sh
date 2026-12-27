#!/usr/bin/env bash
# Builds the Legacy Talk APK with the workspace-local toolchain.
# Toolchain (JDK 17, Android SDK 35, Gradle 8.9) lives in ./.toolchain and
# is NOT committed; see README.md "إعادة البناء" for how it was installed.
set -euo pipefail
cd "$(dirname "$0")"
export JAVA_HOME="$PWD/.toolchain/jdk"
export ANDROID_HOME="$PWD/.toolchain/sdk"
export GRADLE_USER_HOME="$PWD/.toolchain/gradle-home"
echo "sdk.dir=$ANDROID_HOME" > local.properties
./.toolchain/gradle/gradle-8.9/bin/gradle --no-daemon "$@"
